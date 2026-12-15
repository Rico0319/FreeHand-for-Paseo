import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  negotiateProviderCapabilities,
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  requireProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { sessionConfig, pythonLaunch, catalog, mode } from "./catalog.ts";
import { startController } from "./direct.ts";
import { LegacyHistory, normalizePrompt, PromptHistory } from "./history.ts";
import { installation } from "./installation.ts";
import { Questions, questionPrefix } from "./questions.ts";
import {
  freehandHome,
  listSessions,
  nativeId,
  persistence,
  replayTask,
  sessionUsage,
} from "./sessions.ts";

export function createProvider(
  questions = new Questions(),
  history = new LegacyHistory(),
): ProviderRegistration {
  return {
    id: "freehand",
    label: "FreeHand",
    icon: "server/icon.svg",
    description: "Microsoft FreeHand. Runs tools without approval prompts.",
    command: ["freehand"],
    launchWrap: true,
    catalogRefresh: "on_demand",
    async getCatalogCacheKey({ launch }) {
      if (!launch) return;
      const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
      return createHash("sha256")
        .update(JSON.stringify([launch.command, launch.args, env]))
        .digest("hex");
    },
    docsUrl: "https://github.com/microsoft/FreeHand",
    installation,
    async connect(request) {
      if (!request.launch) throw new Error("Paseo did not resolve the FreeHand command.");
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION))
        throw new Error("Incompatible Paseo provider protocol.");
      return connect(await pythonLaunch(request.launch), request.capabilities, questions, history);
    },
  };
}

type Lookup = Extract<ProviderInput, { type: "catalog" | "sessions" }>;
type Open = Extract<ProviderInput, { type: "session.open" }>;
const opened = z.object({ sid: nativeId, config: z.unknown() });

function connect(
  launch: ProviderLaunch,
  offered: readonly string[],
  questions: Questions,
  legacy: LegacyHistory,
): ProviderConnection {
  const capabilities = negotiateProviderCapabilities(offered, [
    "prompt.message",
    "prompt.image",
    "session.persistence",
    "session.list",
    "session.configure",
    "session.launch_wrap",
    "permission",
    "request.cancel",
  ]);
  const listeners = new Set<(event: ProviderEvent) => void>();
  const pending = new Map<string, AbortController>();
  const sessions = new Map<string, ReturnType<typeof startController>>();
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
    return {
      type,
      requestId,
      sessions: await listSessions(freehandHome(launch.env), input, signal),
    };
  }

  function emit(event: ProviderEvent) {
    if (!closed) for (const listener of listeners) listener(event);
  }

  function configEvent(sessionId: string, value: unknown) {
    const event = ProviderEventSchema.parse({ type: "session.config", sessionId, config: value });
    if (event.type !== "session.config") throw new Error("Invalid FreeHand settings.");
    return { ...event, config: { ...event.config, mode: mode.id, modes: [mode] } };
  }

  async function open(input: Open) {
    const { sessionId, requestId } = input;
    const handle = persistence.safeParse(input.persistence);
    if (input.persistence && !handle.success) throw new Error("Invalid FreeHand session ID.");
    let sid = handle.data?.data.sessionId;
    const config = sessionConfig(input.config, !!sid, choices);
    const home = freehandHome({ ...launch.env, ...config.env });
    const history = new PromptHistory(legacy.take(config.env));
    const { PASEO_FH_REPLAY, ...env } = config.env;
    const agentId = env.PASEO_AGENT_ID;
    const ask = agentId && env.PASEO_FH_ASK === "1" && capabilities.includes("permission");
    config.env = { ...env, PASEO_FH_ASK: ask ? "1" : "" };
    let task =
      sid && input.history === "replay"
        ? await replayTask(home, sid, config.cwd).catch(() => undefined)
        : undefined;
    let ready = false;

    function sendTask() {
      if (!task) return;
      emit({
        type: "timeline.item",
        sessionId,
        item: { id: "freehand:task", type: "user_message", text: task },
      });
      task = undefined;
    }
    function usage() {
      const usage = sid && sessionUsage(join(home, "sessions", sid));
      if (usage) emit({ type: "session.usage", sessionId, usage });
    }
    function forward(event: ProviderEvent) {
      questions.observe(event);
      if (event.type === "timeline.item") {
        if (event.item.type === "user_message" && sid) {
          if (task === event.item.text) task = undefined;
          event = { ...event, item: history.identify(event.item, sid) };
        }
        // A silent resume still counts prior user records for the next live ID.
        if (!ready && input.history === "skip") return;
        sendTask();
      }
      if (event.type === "session.turn" && event.state !== "started") usage();
      emit(event);
    }

    if (closed || sessions.has(sessionId)) throw new Error("FreeHand session unavailable.");
    const controller = startController(launch, config, sessionId, forward, () => {
      if (sessions.get(sessionId) !== controller) return;
      sessions.delete(sessionId);
      questions.close(sessionId);
      if (ready)
        emit({
          type: "session.runtime_failed",
          sessionId,
          error: { message: "FreeHand process disconnected." },
        });
    });
    sessions.set(sessionId, controller);
    try {
      const result = opened.parse(
        await controller.request("open", { sid, servers: config.mcpServers }),
      );
      if (sid && sid !== result.sid) throw new Error("FreeHand loaded another session.");
      sid = result.sid;
      const initial = configEvent(sessionId, result.config);
      if (ask) {
        questions.open(sessionId, agentId, forward, (text) =>
          controller.request("answer", { text }),
        );
      }
      sendTask();
      history.ready();
      emit({
        type: "session.opened",
        requestId,
        sessionId,
        restoration: "core",
        cwd: config.cwd,
        persistence: { version: 1, data: { sessionId: sid } },
        capabilities,
      });
      emit(initial);
      usage();
      ready = true;
      emit({ type: "session.ready", sessionId, requestId });
    } catch (error) {
      sessions.delete(sessionId);
      questions.close(sessionId);
      await controller.close();
      throw error;
    }
  }

  async function dispatch(input: Extract<ProviderInput, { sessionId: string }>) {
    if (input.type === "session.open") return open(input);
    const { sessionId } = input;
    const controller = sessions.get(sessionId);
    if (!controller) throw new Error("Unknown FreeHand session.");
    if (input.type === "session.prompt") {
      await controller.request("prompt", normalizePrompt(input.prompt));
    } else if (input.type === "session.close") {
      sessions.delete(sessionId);
      questions.close(sessionId);
      await controller.close();
      emit({ type: "session.closed", sessionId });
      emit({ type: "request.completed", requestId: input.requestId });
    } else if (input.type === "session.configure" || input.type === "session.interrupt") {
      if (input.type === "session.configure") {
        emit(
          configEvent(sessionId, await controller.request("configure", { changes: input.changes })),
        );
      } else await controller.request("interrupt");
      emit({ type: "request.completed", requestId: input.requestId });
    } else throw new Error("Unsupported FreeHand request.");
  }

  return {
    version: PROVIDER_PROTOCOL_VERSION,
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
      if (!("sessionId" in input)) throw new Error("Missing FreeHand session.");
      void dispatch(input).catch((cause) => {
        const error = {
          message:
            cause instanceof Error && !(cause instanceof z.ZodError)
              ? cause.message
              : "Invalid FreeHand response.",
        };
        if (input.type === "session.prompt")
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error },
          });
        else if ("requestId" in input)
          emit({ type: "request.failed", requestId: input.requestId, error });
      });
    },
    async close() {
      closed = true;
      for (const request of pending.values()) request.abort();
      for (const id of sessions.keys()) questions.close(id);
      listeners.clear();
      await Promise.all([...sessions.values()].map((controller) => controller.close()));
      sessions.clear();
    },
  };
}
