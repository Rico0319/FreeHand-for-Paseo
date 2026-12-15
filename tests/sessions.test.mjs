import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions, freehandHome } from "../server/sessions.ts";

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "freehand-index-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "sessions");
  const cwd = join(home, "example project");
  await mkdir(cwd);
  async function add(id, time, options = {}) {
    const dir = join(root, id);
    await mkdir(join(dir, ".state"), { recursive: true });
    await writeFile(
      join(dir, "session.json"),
      JSON.stringify({ id, cwd, interactive: true, ...options }),
    );
    await writeFile(join(dir, "config.json"), "{}");
    if (time) {
      const path = join(dir, "messages.json");
      await writeFile(path, JSON.stringify([{ text: "First question\nMore text", time }]));
      await utimes(path, time, time);
    }
    return dir;
  }
  return { home, root, cwd, add };
}

test("index orders by activity, scopes by real cwd, searches title and ID before applying limit", async (t) => {
  const { home, cwd, add } = await setup(t);
  assert.deepEqual(await listSessions(home), []);
  await add("older", 10, { title: "Old conversation" });
  await add("newer", 20);
  await add("other", 30, { cwd: home });
  await symlink(cwd, join(home, "alias"));
  const results = await listSessions(home, { cwd: join(home, "alias") });
  assert.deepEqual(
    results.map((s) => s.description),
    ["newer", "older"],
  );
  assert.equal(results[0].title, "First question");
  assert.equal(results[0].updatedAt, "1970-01-01T00:00:20.000Z");
  for (const query of ["OLDER", "conVersation"]) {
    assert.deepEqual(await listSessions(home, { query, limit: 1 }), [results[1]]);
  }
  assert.deepEqual(await listSessions(home, { cwd, limit: 1 }), results.slice(0, 1));
  await assert.rejects(listSessions(home, {}, AbortSignal.abort()), { name: "AbortError" });
});

test("skip drafts, broken records, missing workspaces and symlinks while retaining valid chats", async (t) => {
  const { home, root, add } = await setup(t);
  await add("empty");
  await add("not-matching", 20, { id: "wrong" });
  await add("missing", 30, { cwd: join(home, "deleted") });
  await add("invalid id", 20);
  const broken = await add("broken", 40);
  await writeFile(join(broken, "session.json"), "{");
  const good = await add("ok", 50);
  await symlink(good, join(root, "link"));
  const linked = await add("file-link");
  await symlink(join(good, "messages.json"), join(linked, "messages.json"));
  assert.deepEqual(
    (await listSessions(home)).map((s) => s.description),
    ["ok"],
  );
  assert.equal(freehandHome({ HOME: home }), join(home, ".freehand"));
  assert.equal(freehandHome({ HOME: home, FREEHAND_HOME: root }), root);
  assert.throws(() => freehandHome({ FREEHAND_HOME: "relative" }), /absolute/);
});
