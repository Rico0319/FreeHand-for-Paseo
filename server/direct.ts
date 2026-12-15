import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

type Open = Extract<ProviderInput, { type: "session.open" }>;
type Emit = (event: ProviderEvent) => void;
const frameLimit = 16 * 1024 * 1024;
const reply = z.object({
  reply: z.number(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export function startController(
  launch: ProviderLaunch,
  config: Open["config"],
  sessionId: string,
  emit: Emit,
  onExit: () => void,
) {
  const child = spawnProcess(launch.command, launch.args, {
    stdio: "pipe",
    cwd: config.cwd,
    env: { ...launch.env, ...config.env },
    wrap: config.wrap,
  });
  child.stderr.resume();
  let seq = 0,
    closed = false;
  const pending = new Map<number, (error?: Error, result?: unknown) => void>();
  let exited!: () => void;
  const stopped = new Promise<void>((resolve) => {
    exited = resolve;
  });

  function fail() {
    if (closed) return;
    closed = true;
    for (const done of pending.values()) done(new Error("FreeHand process disconnected."));
    onExit();
    void terminateProcess(child).catch(() => {});
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.once("close", () => {
    exited();
    fail();
  });

  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    if (closed) return;
    try {
      buffer += data;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        if (end > frameLimit) return fail();
        const value = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if ("reply" in value) {
          const result = reply.parse(value);
          pending.get(result.reply)?.(
            result.error ? new Error(result.error) : undefined,
            result.result,
          );
        } else {
          const event = ProviderEventSchema.parse({ ...value, sessionId });
          if (!["timeline.item", "session.turn", "session.prompt_result"].includes(event.type))
            return fail();
          emit(event);
        }
      }
      if (buffer.length > frameLimit) fail();
    } catch {
      fail();
    }
  });

  async function request(op: string, payload: Record<string, unknown> = {}) {
    if (closed) throw new Error("FreeHand session closed.");
    const id = ++seq;
    const message = JSON.stringify({ id, op, ...payload }) + "\n";
    if (Buffer.byteLength(message) > frameLimit)
      throw new Error("FreeHand request exceeds 16 MiB.");
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(fail, op === "interrupt" ? 12_000 : 30_000);
      pending.set(id, (error, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      });
      child.stdin.write(message);
    });
  }

  async function close() {
    if (!closed) {
      closed = true;
      for (const done of pending.values()) done(new Error("FreeHand session closed."));
      child.stdin.end();
    }
    const term = setTimeout(() => void terminateProcess(child, "SIGTERM").catch(() => {}), 3000);
    const kill = setTimeout(() => void terminateProcess(child, "SIGKILL").catch(() => {}), 5000);
    const deadline = setTimeout(exited, 6000);
    await stopped;
    for (const timer of [term, kill, deadline]) clearTimeout(timer);
  }
  return { request, close };
}
