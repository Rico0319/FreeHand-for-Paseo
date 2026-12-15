import { constants, lstatSync, readFileSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { ProviderInput, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";

export function freehandHome(env: NodeJS.ProcessEnv) {
  const home = env.FREEHAND_HOME || join(env.HOME || homedir(), ".freehand");
  if (!isAbsolute(home)) throw new Error("Set FREEHAND_HOME to an absolute path.");
  return home;
}

// Match the IDs accepted by FreeHand's session/load, including older session names.
export const nativeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
export const persistence = z.object({
  version: z.literal(1),
  data: z.object({ sessionId: nativeId }),
});

const sessionInfo = z.object({
  id: nativeId,
  cwd: z.string().refine(isAbsolute),
  title: z.string().nullish(),
  interactive: z.boolean().optional(),
});
const state = z.object({ turn: z.number().optional() });
const messages = z.array(z.object({ text: z.string().optional() }));

// Never follow a link to a file outside a session, wait on a FIFO, or load
// unbounded transcripts into memory just to render the picker.
async function smallFile(path: string, maxBytes = 128 * 1024) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) return;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readJson<T>(path: string, schema: z.ZodType<T>, maxBytes?: number) {
  try {
    const raw = await smallFile(path, maxBytes);
    if (raw) return schema.safeParse(JSON.parse(raw)).data;
  } catch {
    // A missing or partially written record must not hide other sessions.
  }
}

async function originalTask(directory: string) {
  // In -p sessions the first prompt lives in task.md, outside the ACP journal.
  // Only show the user's part, never project context or skill instructions.
  const raw = await smallFile(join(directory, "task.md"), 1024 * 1024).catch(() => undefined);
  if (!raw) return;
  if (!raw.startsWith("<context>")) return raw.trim();
  const separator = "</context>\n\n";
  const end = raw.indexOf(separator);
  if (end >= 0) return raw.slice(end + separator.length).trim();
}

export async function replayTask(home: string, id: string, cwd: string) {
  const dir = join(home, "sessions", nativeId.parse(id));
  if (!(await lstat(dir)).isDirectory()) return;
  const info = await readJson(join(dir, "session.json"), sessionInfo);
  if (
    info?.id !== id ||
    info.interactive !== false ||
    (await realpath(info.cwd)) !== (await realpath(cwd))
  )
    return;
  return originalTask(dir);
}

async function summary(
  root: string,
  id: string,
  cwd?: string,
): Promise<ProviderSessionSummary | undefined> {
  const dir = join(root, id);
  const info = await readJson(join(dir, "session.json"), sessionInfo);
  if (!info || info.id !== id) return;
  if (cwd && info.cwd !== cwd && (await realpath(info.cwd)) !== cwd) return;
  if (!(await lstat(join(dir, "config.json"))).isFile() || !(await stat(info.cwd)).isDirectory()) return;

  const metaPath = join(dir, ".state", "meta.json");
  const hasState = await lstat(join(dir, ".state")).then(
    (s) => s.isDirectory(),
    () => false,
  );
  const meta = hasState ? await readJson(metaPath, state) : undefined;
  const messagePath = join(dir, "messages.json");
  const records = await readJson(messagePath, messages, 1024 * 1024);
  const messageFile = await lstat(messagePath).catch(() => undefined);
  const oversized = messageFile?.isFile() && messageFile.size > 1024 * 1024;
  // Same draft exclusion as 'freehand sessions --all'.
  if (!meta?.turn && !records?.length && !oversized) return;

  const task = info.interactive === false && !info.title ? await originalTask(dir) : undefined;
  const title = info.title?.trim() || task || records?.[0]?.text?.trim() || id;
  const updatedAt = Math.max(
    meta ? (await lstat(metaPath)).mtimeMs : 0,
    messageFile?.isFile() ? messageFile.mtimeMs : 0,
  );
  return {
    persistence: { version: 1, data: { sessionId: id } },
    cwd: info.cwd,
    title: title.split(/\r?\n/, 1)[0].slice(0, 120),
    description: id,
    updatedAt: new Date(updatedAt).toISOString(),
  };
}

type Filters = Pick<Extract<ProviderInput, { type: "sessions" }>, "cwd" | "query" | "limit">;

export async function listSessions(home: string, filters: Filters = {}, signal?: AbortSignal) {
  const root = join(home, "sessions");
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const cwd = filters.cwd && (await realpath(filters.cwd));
  const query = filters.query?.trim().toLowerCase();
  const found: ProviderSessionSummary[] = [];
  // Keep descriptor usage bounded even for a large FreeHand home.
  for (let i = 0; i < entries.length; i += 12) {
    signal?.throwIfAborted();
    await Promise.all(
      entries.slice(i, i + 12).map(async (entry) => {
        if (!entry.isDirectory() || !nativeId.safeParse(entry.name).success) return;
        const item = await summary(root, entry.name, cwd).catch(() => undefined);
        if (!item) return;
        if (query && ![entry.name, item.title, item.cwd].some((v) => v?.toLowerCase().includes(query)))
          return;
        found.push(item);
      }),
    );
  }
  return found
    .sort(
      (a, b) => b.updatedAt!.localeCompare(a.updatedAt!) || a.description!.localeCompare(b.description!),
    )
    .slice(0, filters.limit);
}

// The adapter emits config and ready synchronously after session.opened.
// Read only small snapshots here, never messages or the transcript.
function snapshot<T>(path: string, schema: z.ZodType<T>) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= 128 * 1024) {
      return schema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
    }
  } catch {
    // A missing measurement should not break replay.
  }
}

const configSchema = z.object({
  model: z.string().optional(),
  reasoning_effort: z
    .string()
    .nullish()
    .transform((v) => v ?? undefined),
  context_window: z
    .number()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
});
const count = z.number().int().nonnegative().optional();
const usageSchema = z.object({
  input_tokens: count,
  cached_tokens: count,
  output_tokens: count,
  last_context_tokens: count,
  cost_usd: z.number().nonnegative().optional(),
  cost_known: z.boolean().optional(),
});

export function savedSession(dir: string) {
  return { dir, ...snapshot(join(dir, "config.json"), configSchema) };
}

export function sessionUsage(saved: ReturnType<typeof savedSession>) {
  const meta = snapshot(join(saved.dir, ".state", "meta.json"), usageSchema);
  if (!meta) return;
  return {
    inputTokens: meta.input_tokens,
    cachedInputTokens: meta.cached_tokens,
    outputTokens: meta.output_tokens,
    contextWindowUsedTokens: meta.last_context_tokens,
    contextWindowMaxTokens: saved.context_window,
    totalCostUsd: meta.cost_known === false ? undefined : meta.cost_usd,
  };
}
