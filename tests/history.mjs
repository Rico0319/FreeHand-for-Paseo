import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDaemon } from "./daemon.mjs";

test("reload preserves repeated prompts, appends a CLI turn once, and rejects a changed prefix", async () => {
  await withDaemon(async ({ client, id, paseo, run, home }) => {
    const [sid] = await readdir(join(home, "sessions"));
    const journal = join(home, "sessions", sid, "log", "journal.jsonl");
    const prompts = async () =>
      JSON.parse(await paseo("logs", id, "--json"))
        .items.filter((i) => i.type === "user_message")
        .map((i) => i.text);
    const expected = ["original CLI context", "same prompt", "same prompt"];
    await paseo("send", id, "same prompt");
    await paseo("send", id, "same prompt");
    assert.ok(!(await client.refreshAgent(id)).historyDiverged);
    assert.deepEqual(await prompts(), expected);
    await run("freehand", "--resume", sid, "-p", "added from CLI");
    expected.push("added from CLI");
    for (let i = 0; i < 2; ++i) {
      assert.ok(!(await client.refreshAgent(id)).historyDiverged);
      assert.deepEqual(await prompts(), expected);
    }
    // Only the disposable fixture is altered. Never reconcile rewritten history.
    const old = await readFile(journal, "utf8");
    assert.ok(old.includes("same prompt"));
    await writeFile(journal, old.replace("same prompt", "different prompt"));
    assert.equal((await client.refreshAgent(id)).historyDiverged, true);
    assert.deepEqual(await prompts(), expected);
  });
});
