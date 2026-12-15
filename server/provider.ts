import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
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
import { acpConfig, acpLaunch, catalog, cliArgs, mode } from "./catalog.ts";
import {
  freehandHome,
  listSessions,
  persistence,
  replayTask,
  savedSession,
  sessionUsage,
} from "./sessions.ts";

const docs = "https://github.com/microsoft/FreeHand";
const acp = runAcpProvider({
  id: "freehand",
  label: "FreeHand",
  icon: "server/icon.svg",
  description: "Microsoft FreeHand. Runs tools without approval prompts.",
  command: ["freehand", "acp"],
});

export function createProvider(): ProviderRegistration {
  return {
    ...acp,
    docsUrl: docs + "/blob/main/docs/acp.md",
    installation: {
      installUrl: docs,
      updateUrl: docs,
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const { stdout } = await execCommand(launch.command, [...cliArgs(launch), "--version"], {
          env: launch.env,
          signal,
          timeout: 5000,
        });
        return { status: "installed", version: stdout.trim().replace(/^freehand\s+/i, "") };
      },
    },
    async connect(request) {
      const { launch } = request;
      if (!launch) throw new Error("Paseo did not resolve the FreeHand command.");
      const connection = await acp.connect({ ...request, launch: acpLaunch(launch) });
      return adapt(connection, launch, request.capabilities);
    },
  };
}

type Lookup = Extract<ProviderInput, { type: "catalog" | "sessions" }>;

async function lookup(
  input: Lookup,
  launch: ProviderLaunch,
  signal: AbortSignal,
): Promise<ProviderEvent> {
  const { type, requestId } = input;
  if (type === "catalog") return { type, requestId, catalog: await catalog(launch, signal) };
  return { type, requestId, sessions: await listSessions(freehandHome(launch.env), input, signal) };
}

function adapt(
  acp: ProviderConnection,
  launch: ProviderLaunch,
  offered: readonly string[],
): ProviderConnection {
  // FreeHand implements session/load but omits session/list. Supply the local
  // index and use the same persistence format the adapter emits on open.
  const capabilities: readonly string[] = negotiateProviderCapabilities(offered, [
    ...acp.capabilities.filter(
      (c) => !["session.configure", "permission", "prompt.command"].includes(c),
    ),
    "session.list",
  ]);
  const listeners = new Set<(event: ProviderEvent) => void>();
  const pending = new Map<string, AbortController>();
  const opened = new Map<string, ReturnType<typeof savedSession>>();
  const opening = new Map<string, { home: string; sessionId: string }>();
  const tasks = new Map<string, string>();
  let closed = false;

  function emit(event: ProviderEvent) {
    if (!closed) for (const listener of listeners) listener(event);
  }

  const unsubscribe = acp.onEvent((event) => {
    if (event.type === "request.failed") {
      const session = opening.get(event.requestId);
      if (session) tasks.delete(session.sessionId);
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
        opened.set(event.sessionId, savedSession(join(home, "sessions", handle.data.data.sessionId)));
      }
      emit({ ...event, capabilities: event.capabilities.filter((c) => capabilities.includes(c)) });
      return;
    }
    if (event.type === "session.config") {
      const saved = opened.get(event.sessionId);
      const model = saved?.model;
      const effort = saved?.reasoning_effort;
      emit({
        ...event,
        config: {
          ...event.config,
          mode: mode.id,
          modes: [mode],
          model,
          thinkingOption: effort,
          models: model
            ? [{ id: model, label: model, contextWindowMaxTokens: saved.context_window }]
            : [],
          thinkingOptions: effort ? [{ id: effort, label: effort }] : [],
        },
      });
      return;
    }
    if (event.type === "session.ready" || (event.type === "session.turn" && event.state !== "started")) {
      const saved = opened.get(event.sessionId);
      const usage = saved && sessionUsage(saved);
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
        void lookup(input, launch, controller.signal)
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
      const config = acpConfig(input.config, !!input.persistence);
      const home = freehandHome({ ...launch.env, ...config.env });
      if (input.persistence && input.history === "replay") {
        const id = persistence.parse(input.persistence).data.sessionId;
        const task = await replayTask(home, id, config.cwd).catch(() => undefined);
        if (task) tasks.set(input.sessionId, task);
      }
      opening.set(input.requestId, { home, sessionId: input.sessionId });
      try {
        await acp.send({ ...input, config });
      } catch (error) {
        opening.delete(input.requestId);
        tasks.delete(input.sessionId);
        throw error;
      }
    },
    async close() {
      closed = true;
      for (const request of pending.values()) request.abort();
      unsubscribe();
      listeners.clear();
      await acp.close();
    },
  };
}
