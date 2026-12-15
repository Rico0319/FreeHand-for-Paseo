import { randomUUID } from "node:crypto";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import type { AcpRequest } from "@getpaseo/plugin/server/acp";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const toolName = "ask_user_question";
export const questionPrefix = "freehand-question:";
const question = z.object({
  title: z.string().trim().min(1).max(1000),
  options: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  multiSelect: z.boolean().optional(),
});
const form = z.object({ questions: z.array(question).min(1).max(4) });
type Form = z.infer<typeof form>;
type Pending = Form & { id: string };
type Session = {
  agentId: string;
  emit: (event: ProviderEvent) => void;
  request?: AcpRequest;
  running: boolean;
  pending?: Pending;
  submitting?: boolean;
  followUp?: { id: string; text: string };
};

function answerText(pending: Pending, response: ProviderPermissionResponse) {
  if (response.behavior !== "allow") return;
  const answers = z.record(z.string(), z.string()).parse(response.updatedInput?.answers);
  const pairs = pending.questions.map(({ title }, i) => {
    const answer = (answers[String(i)] ?? answers[`Question ${i + 1}`])?.trim();
    if (!answer) throw new Error(`Missing answer for question ${i + 1}.`);
    return title + "\n" + answer;
  });
  return "Answers to your questions:\n\n" + pairs.join("\n\n");
}

// A question belongs to a provider session, not to an individual ACP prompt.
// Ordinary ACP elicitations are automatically canceled when the turn finishes.
export class Questions {
  private sessions = new Map<string, Session>();
  private agents = new Map<string, string>();

  register(server: PluginServerContext) {
    const tool = defineAgentTool({
      name: toolName,
      description:
        "Ask the user 1–4 questions asynchronously. Use title, optional string options and optional multiSelect. Continue independent work immediately. The reply arrives as a user message. Silence never means approval. Do not request secrets.",
      input: form,
      execute: (input, { agent, signal }) => {
        signal.throwIfAborted();
        const sessionId = this.agents.get(agent.id);
        if (!sessionId || agent.provider !== "freehand")
          throw new Error("FreeHand session unavailable.");
        return this.ask(sessionId, input);
      },
    });
    server.addHook("agent.open.before", async ({ request }) => {
      if (
        request.provider !== "freehand" ||
        request.purpose !== "interactive" ||
        request.background ||
        !request.capabilities.tools ||
        request.capabilities.disabledTools.includes(toolName)
      )
        return;
      return { ...request, tools: [...request.tools, tool], env: { ...request.env, PASEO_FH_ASK: "1" } };
    });
    // By this point the permission is cleared in Paseo. Submitting earlier
    // would race the host's permission response and possibly interrupt a turn.
    server.addHook("agent.permission.after", async ({ agent, requestId }, { paseo }) => {
      if (agent.provider !== "freehand" || !requestId.startsWith(questionPrefix)) return;
      const id = this.agents.get(agent.id);
      if (!id) return;
      const session = this.sessions.get(id);
      if (!session || session.followUp?.id !== requestId) return;
      const { text } = session.followUp;
      session.followUp = undefined;
      try {
        await paseo.agents.ref(agent.id).send(text, { activeTurnBehavior: "queue" });
      } catch {
        session.emit({
          type: "session.notice",
          sessionId: id,
          notice: {
            id: requestId,
            severity: "error",
            title: "Could not deliver the answer. Send it again in chat.",
          },
        });
      }
    });
  }

  open(sessionId: string, agentId: string, emit: Session["emit"]) {
    this.sessions.set(sessionId, { agentId, emit, running: false });
    this.agents.set(agentId, sessionId);
  }

  connect(sessionId: string, request: AcpRequest) {
    const session = this.sessions.get(sessionId);
    if (session) session.request = request;
  }

  close(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (this.agents.get(session.agentId) === sessionId) this.agents.delete(session.agentId);
  }

  observe(event: ProviderEvent) {
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      this.close(event.sessionId);
    if (event.type !== "session.turn") return;
    const session = this.sessions.get(event.sessionId);
    if (!session) return;
    session.running = event.state === "started";
    if ((event.state === "failed" || event.state === "canceled") && session.pending) {
      const permissionId = session.pending.id;
      session.pending = undefined;
      session.emit({ type: "session.permission_resolved", sessionId: event.sessionId, permissionId });
    }
  }

  private ask(sessionId: string, input: Form) {
    const session = this.sessions.get(sessionId);
    if (!session?.running || !session.request) throw new Error("Ask during a running FreeHand turn.");
    if (session.pending || session.followUp)
      return { isError: true, text: "A question is already pending. Continue independent work." };
    const id = questionPrefix + randomUUID();
    const questions = input.questions.map(({ title, options, multiSelect }, i) => ({
      id: String(i),
      header: `Question ${i + 1}`,
      question: title,
      options: [...new Set(options)].map((label) => ({ label })),
      multiSelect: !!multiSelect,
      isOther: true,
    }));
    session.pending = { id, ...input };
    session.emit({
      type: "session.permission",
      sessionId,
      request: {
        id,
        name: "request_user_input_async",
        kind: "question",
        title: "FreeHand",
        input: { questions },
      },
    });
    return {
      text: "Questions sent asynchronously. Continue independent work. No decision has been made. Do not poll or assume consent.",
    };
  }

  async respond(input: Extract<ProviderInput, { type: "session.permission" }>) {
    const { sessionId, permissionId, response } = input;
    const session = this.sessions.get(sessionId);
    if (!session || session.pending?.id !== permissionId)
      throw new Error("This question is no longer pending.");
    if (session.submitting) throw new Error("Already submitting this answer.");
    const text = answerText(session.pending, response);
    if (text) {
      session.submitting = true;
      let queued = false;
      try {
        if (session.running && session.request) {
          const reply = await session.request("_freehand/answer", { text });
          queued = z.object({ queued: z.boolean() }).parse(reply).queued;
        }
      } finally {
        session.submitting = false;
      }
      if (this.sessions.get(sessionId) !== session || session.pending?.id !== permissionId) return;
      if (queued) {
        session.emit({
          type: "timeline.item",
          sessionId,
          item: { type: "user_message", id: permissionId, text },
        });
      } else {
        session.followUp = { id: permissionId, text };
      }
    }
    session.pending = undefined;
    session.emit({ type: "session.permission_resolved", sessionId, permissionId });
  }
}
