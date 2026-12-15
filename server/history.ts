import { createHash, randomUUID } from "node:crypto";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderPrompt, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";

// FreeHand records a single trimmed string. Send the controller exactly that
// string, including the separator between a handoff/attachment and the prompt.
export function normalizePrompt(prompt: ProviderPrompt) {
  if (prompt.input.type !== "message") throw new Error("Expected a FreeHand message.");
  const { content } = prompt.input;
  const images = content.filter((part) => part.type === "image");
  const text =
    content
      .flatMap((part) =>
        part.type === "image" ? [] : [part.type === "text" ? part.text : JSON.stringify(part)],
      )
      .join("\n\n")
      .trim() || (images.length ? "(see the image)" : "");
  return { client: prompt.clientMessageId, text, images };
}

type UserItem = Extract<ProviderTimelineItem, { type: "user_message" }>;
type LegacyIds = Map<string, string[]>;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Up to 0.3.0, imported prompts had ACP chunk IDs and live prompts used
// the client ID. Only the original Paseo timeline knows those identifiers.
// Keep just hashes and IDs, oldest first. Never substitute stored text for
// FreeHand history, or validate a prompt from a previous provider segment.
async function legacyIds(agentId: string, { paseo, signal }: PluginHookContext) {
  const timeline = paseo.agents.ref(agentId).timeline;
  const ids: LegacyIds = new Map();
  // Start at the active segment, stopping as soon as we reach an ID from
  // the native integration. New conversations need at most one data page.
  const tail = await timeline.refetch({ direction: "tail", projection: "canonical", limit: 1 });
  if (tail.error || !tail.entries.length) return;
  const { epoch } = tail;
  let seq = tail.activeSegmentStartSeq ?? 0;
  do {
    signal.throwIfAborted();
    const page = await timeline.refetch({
      direction: "after",
      cursor: { epoch, seq },
      projection: "canonical",
      limit: 100,
    });
    if (page.error || page.staleCursor || page.reset || page.gap || page.epoch !== epoch) return;
    for (const { item, turnId, provider } of page.entries) {
      if (item.type === "provider_switch") return;
      if (provider !== "freehand" || item.type !== "user_message") continue;
      const id = item.messageId;
      if (turnId?.startsWith("freehand:") || id?.match(/^freehand:[^:]+:user:/)) return ids;
      if (
        !id ||
        !(
          id.startsWith("user_message_chunk:") ||
          id.startsWith("freehand-question:") ||
          (item.clientMessageId === id && turnId === "acp:" + id)
        )
      )
        continue;
      const key = digest(item.text);
      const matches = ids.get(key) ?? [];
      matches.push(id);
      ids.set(key, matches);
    }
    if (!page.hasNewer || !page.endCursor || page.endCursor.seq <= seq) return ids;
    seq = page.endCursor.seq;
  } while (true);
}

export class LegacyHistory {
  private pending = new Map<string, LegacyIds>();

  register(server: PluginServerContext) {
    server.addHook("agent.open.before", async ({ request }, context) => {
      if (request.provider !== "freehand" || !["refresh", "resume"].includes(request.reason))
        return;
      const ids = await legacyIds(request.agentId, context).catch(() => undefined);
      if (!ids?.size) return;
      const token = randomUUID();
      this.pending.set(token, ids);
      // An aborted launch may never reach session.open.
      setTimeout(() => this.pending.delete(token), 60_000).unref();
      return { ...request, env: { ...request.env, PASEO_FH_REPLAY: token } };
    });
  }

  take(env: Readonly<Record<string, string>>) {
    const token = env.PASEO_FH_REPLAY;
    const ids = this.pending.get(token);
    this.pending.delete(token);
    return ids;
  }
}

// Count only user records on FreeHand's active branch. Tool output, reasoning,
// retries and adjacent user messages must not change their identities.
export class PromptHistory {
  private next = 0;
  private legacy?: LegacyIds;

  constructor(ids?: LegacyIds) {
    this.legacy = ids;
    for (const matches of ids?.values() ?? []) matches.reverse();
  }

  ready() {
    this.legacy = undefined;
  }

  identify(item: UserItem, nativeId: string): UserItem {
    let text = item.text;
    const ordinal = this.next++;
    let id = this.legacy?.get(digest(text))?.pop();
    if (!id && this.legacy && text.startsWith("<chat-history-summary>\n")) {
      // Old ACP echoes used ONE newline between blocks. Change only the
      // outer wrapper boundary if the visible prompt matches exactly.
      const boundary = "</chat-history-summary>\n\n";
      const split = text.lastIndexOf(boundary);
      if (split >= 0) {
        const body = text.slice(split + boundary.length);
        id = this.legacy.get(digest(body))?.pop();
        if (id) text = text.slice(0, split + boundary.length - 1) + body;
      }
    }
    const messageId = id ?? `freehand:${nativeId}:user:${ordinal}`;
    return { ...item, id: messageId, messageId, text };
  }
}
