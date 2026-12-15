import { join } from "node:path";
import { installation } from "./installation.ts";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { acpConfig, acpLaunch, catalog, mode } from "./catalog.ts";
import { freehandHome, listSessions, persistence, replayTask, sessionUsage } from "./sessions.ts";
import { Questions, questionPrefix } from "./questions.ts";

const docs = "https://github.com/microsoft/FreeHand";
export function createProvider(questions = new Questions()): ProviderRegistration {
  const acp = runAcpProvider({
    id: "freehand",
    label: "FreeHand",
    icon: "server/icon.svg",
    description: "Microsoft FreeHand. Runs tools without approval prompts.",
    command: ["freehand", "acp"],
    transformers: [
      {
        async configure(change, context) {
          if (change.target === "mode" && change.value === mode.id) {
            questions.connect(context.sessionId, context.request);
            return "handled";
          }
          if (
            change.target === "thinking" &&
            (change.value === null || change.value === "default") &&
            !context.catalog().thinkingOptions?.length
          )
            return "handled";
          if ((change.target === "model" || change.target === "thinking") && change.value === null) {
            await context.apply({ ...change, value: "default" });
            return "handled";
          }
          return "pass";
        },
      },
    ],
  });

  return {
    ...acp,
    docsUrl: docs + "/blob/main/docs/acp.md",
    installation,
    async connect(request) {
      const { launch } = request;
      if (!launch) throw new Error("Paseo did not resolve the FreeHand command.");
      const runtime = await acpLaunch(launch);
      const connection = await acp.connect({ ...request, launch: runtime });
      return adapt(connection, runtime, request.capabilities, questions);
    },
  };
}

type Lookup = Extract<ProviderInput, { type: "catalog" | "sessions" }>;

function adapt(
  acp: ProviderConnection,
  launch: ProviderLaunch,
  offered: readonly string[],
  questions: Questions,
): ProviderConnection {
  // FreeHand implements session/load but omits session/list. Supply the local
  // index and use the same persistence format the adapter emits on open.
  const capabilities: readonly string[] = negotiateProviderCapabilities(offered, [
    ...acp.capabilities.filter((c) => c !== "prompt.command"),
    "session.list",
  ]);
  const listeners = new Set<(event: ProviderEvent) => void>();
  const pending = new Map<string, AbortController>();
  const opened = new Map<string, string>();
  const opening = new Map<string, { home: string; sessionId: string }>();
  const tasks = new Map<string, string>();
  let closed = false;
  let choices = "";

  async function lookup(input: Lookup, signal: AbortSignal): Promise<ProviderEvent> {
    const { type, requestId } = input;
    if (type === "catalog") {
      const result = await catalog(launch, signal);
      signal.throwIfAborted();
      choices = result.choices;
      return { type, requestId, catalog: result.catalog };
    }
    return { type, requestId, sessions: await listSessions(freehandHome(launch.env), input, signal) };
  }

  function emit(event: ProviderEvent) {
    if (!closed) for (const listener of listeners) listener(event);
  }

  const unsubscribe = acp.onEvent((event) => {
    questions.observe(event);
    if (event.type === "request.failed") {
      const session = opening.get(event.requestId);
      if (session) {
        tasks.delete(session.sessionId);
        questions.close(session.sessionId);
      }
      opening.delete(event.requestId);
    }
    if (event.type === "timeline.item" || event.type === "session.opened") {
      const task = tasks.get(event.sessionId);
      tasks.delete(event.sessionId);
      if (
        task &&
        !(
          event.type === "timeline.item" &&
          event.item.type === "user_message" &&
          event.item.text === task
        )
      ) {
        emit({
          type: "timeline.item",
          sessionId: event.sessionId,
          item: { id: "freehand:task", type: "user_message", text: task },
        });
      }
    }
    if (event.type === "session.opened") {
      const home = opening.get(event.requestId!)?.home;
      opening.delete(event.requestId!);
      const handle = persistence.safeParse(event.persistence);
      if (home && handle.success) {
        opened.set(event.sessionId, join(home, "sessions", handle.data.data.sessionId));
      }
      emit({ ...event, capabilities: event.capabilities.filter((c) => capabilities.includes(c)) });
      return;
    }
    if (event.type === "session.config") {
      emit({ ...event, config: { ...event.config, mode: mode.id, modes: [mode] } });
      return;
    }
    if (event.type === "session.ready" || (event.type === "session.turn" && event.state !== "started")) {
      const directory = opened.get(event.sessionId);
      const usage = directory && sessionUsage(directory);
      if (usage) emit({ type: "session.usage", sessionId: event.sessionId, usage });
    }
    if (event.type === "session.closed") opened.delete(event.sessionId);
    emit(event);
  });

  return {
    version: acp.version,
    capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(input) {
      if (closed) throw new Error("FreeHand connection closed.");
      requireProviderCapabilities(capabilities, input);
      if (input.type === "request.cancel") {
        pending.get(input.requestId)?.abort();
        return;
      }
      if (input.type === "sessions" || input.type === "catalog") {
        const controller = new AbortController();
        pending.set(input.requestId, controller);
        void lookup(input, controller.signal)
          .then(
            (event) => {
              if (!controller.signal.aborted) emit(event);
            },
            (error) => {
              if (!controller.signal.aborted)
                emit({
                  type: "request.failed",
                  requestId: input.requestId,
                  error: { message: String(error) },
                });
            },
          )
          .finally(() => pending.delete(input.requestId));
        return;
      }
      if (input.type === "session.permission" && input.permissionId.startsWith(questionPrefix))
        return questions.respond(input);
      if (input.type !== "session.open") return acp.send(input);
      // A malformed import must never silently create a different session.
      if (input.persistence && !persistence.safeParse(input.persistence).success) {
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "Invalid FreeHand session ID." },
        });
        return;
      }
      const config = acpConfig(input.config, !!input.persistence, choices);
      const home = freehandHome({ ...launch.env, ...config.env });
      if (input.persistence && input.history === "replay") {
        const id = persistence.parse(input.persistence).data.sessionId;
        const task = await replayTask(home, id, config.cwd).catch(() => undefined);
        if (task) tasks.set(input.sessionId, task);
      }
      const agentId = config.env.PASEO_AGENT_ID;
      if (agentId && config.env.PASEO_FH_ASK === "1" && capabilities.includes("permission")) {
        questions.open(input.sessionId, agentId, emit);
        // Applying the fixed mode once gives the transformer the ACP request
        // function bound to this exact session, also on imports and resumes.
        config.mode = mode.id;
      } else {
        config.env = { ...config.env, PASEO_FH_ASK: "" };
      }
      opening.set(input.requestId, { home, sessionId: input.sessionId });
      try {
        await acp.send({ ...input, config });
      } catch (error) {
        opening.delete(input.requestId);
        tasks.delete(input.sessionId);
        questions.close(input.sessionId);
        throw error;
      }
    },
    async close() {
      closed = true;
      for (const request of pending.values()) request.abort();
      for (const id of opened.keys()) questions.close(id);
      for (const { sessionId } of opening.values()) questions.close(sessionId);
      unsubscribe();
      listeners.clear();
      await acp.close();
    },
  };
}
