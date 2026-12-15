import assert from "node:assert/strict";
import { test } from "node:test";
import { LegacyHistory, PromptHistory, normalizePrompt } from "../server/history.ts";

function row(messageId, text, turnId, provider = "freehand") {
  return {
    provider,
    turnId,
    item: {
      type: "user_message",
      messageId,
      text,
      ...(turnId ? { clientMessageId: messageId } : {}),
    },
  };
}

async function loadLegacy(pages) {
  let hook;
  const ledger = new LegacyHistory();
  ledger.register({
    addHook: (_, handler) => {
      hook = handler;
    },
  });
  let count = 0;
  const timeline = {
    refetch: async ({ direction, cursor }) => {
      if (direction === "tail") return { epoch: "v1", activeSegmentStartSeq: 17, entries: [{}] };
      assert.equal(direction, "after");
      assert.equal(cursor.seq, 17 + count);
      const entries = pages[count++];
      return {
        entries,
        epoch: "v1",
        hasNewer: count < pages.length,
        endCursor: { epoch: "v1", seq: 17 + count },
      };
    },
  };
  const request = { provider: "freehand", agentId: "a", env: {}, reason: "refresh" };
  const result = await hook(
    { request },
    { signal: new AbortController().signal, paseo: { agents: { ref: () => ({ timeline }) } } },
  );
  assert.ok(result?.env.PASEO_FH_REPLAY);
  const ids = ledger.take(result.env);
  assert.equal(ledger.take(result.env), undefined);
  const history = new PromptHistory(ids);
  return (text) => history.identify({ type: "user_message", id: "temporary", text }, "test");
}

test("old ACP handoffs and duplicate user messages recover IDs only on exact matches", async () => {
  const read = await loadLegacy([
    [row("first", "go", "acp:first"), row("second", "yes", "acp:second")],
    [row("third", "yes", "acp:third"), row("fourth", "yes", "freehand:fourth")],
  ]);
  const summary =
    "<chat-history-summary>\ninner\n</chat-history-summary>\n\nstill summary\n</chat-history-summary>";
  const first = read(summary + "\n\ngo");
  assert.equal(first.messageId, "first");
  assert.equal(first.text, summary + "\ngo");
  assert.equal(read("yes").messageId, "second");
  assert.equal(read("peer message").messageId, "freehand:test:user:2");
  assert.equal(read("yes").messageId, "third");
  assert.equal(read("yes").messageId, "freehand:test:user:4");
});

test("old imports, answers and mismatches retain the native content", async () => {
  const read = await loadLegacy([
    [
      row("user_message_chunk:1", "imported"),
      row("freehand-question:q", "answer"),
      row("msg", "original", "acp:msg"),
    ],
  ]);
  assert.equal(read("imported").messageId, "user_message_chunk:1");
  assert.equal(read("answer").messageId, "freehand-question:q");
  const changed = read("<chat-history-summary>\nbody\n</chat-history-summary>\n\nchanged");
  assert.equal(changed.messageId, "freehand:test:user:2");
  assert.ok(changed.text.endsWith("\n\nchanged"));
});

test("prompt preparation preserves embedded newlines and image-only turn labels", () => {
  const image = { type: "image", mimeType: "image/png", data: "data" };
  const prompt = (...content) =>
    normalizePrompt({ clientMessageId: "id", input: { type: "message", content } });
  assert.deepEqual(prompt({ type: "text", text: " a\n\nb" }, { type: "text", text: "c " }, image), {
    client: "id",
    text: "a\n\nb\n\nc",
    images: [image],
  });
  assert.deepEqual(prompt(image), { client: "id", text: "(see the image)", images: [image] });
});
