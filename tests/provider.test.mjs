import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { PROVIDER_CAPABILITIES, ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { createProvider } from "../server/provider.ts";
import { fixture } from "./fixture.mjs";

const command = process.env.FREEHAND_BIN || "freehand";

async function setup(t) {
  const f = await fixture();
  t.after(() => f.close());
  const registration = createProvider();
  const launch = { command, args: ["acp"], env: f.env };
  const connection = await registration.connect({
    launch,
    versions: [1],
    capabilities: PROVIDER_CAPABILITIES,
  });
  t.after(() => connection.close());
  const events = [];
  connection.onEvent((e) => events.push(e));
  let counter = 0;
  async function send(input, done = (e) => e.requestId === input.requestId, expectFailure = false) {
    const start = events.length;
    const { resolve, reject, promise } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error("Timed out on " + input.type)), 12000);
    const stop = connection.onEvent((e) => {
      if (e.type === "request.failed" || done(e)) resolve();
    });
    try {
      await connection.send(input);
      await promise;
      const result = events.slice(start);
      for (const e of result) ProviderEventSchema.parse(e);
      assert.equal(
        result.at(-1).type === "request.failed",
        expectFailure,
        JSON.stringify(result.at(-1)),
      );
      return result;
    } finally {
      stop();
      clearTimeout(timer);
    }
  }
  const request = (type, rest = {}) => ({ type, requestId: String(++counter), ...rest });
  const open = (sessionId, persistence, history = "replay", config = {}, fail = false) =>
    send(
      request("session.open", {
        sessionId,
        persistence,
        history,
        config: { cwd: f.cwd, env: {}, mcpServers: {}, persist: true, settings: {}, ...config },
      }),
      (e) => e.type === "session.ready",
      fail,
    );
  const prompt = (sessionId, text, done) =>
    send(
      {
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId: String(++counter),
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      },
      done || ((e) => e.type === "session.turn" && e.state !== "started"),
    );
  return { ...f, connection, events, request, send, open, prompt };
}

test("import a CLI session, replay the first task, continue and reopen the same ID", async (t) => {
  const { home, env, cwd, requests, connection, send, open, request, prompt } = await setup(t);
  assert.ok(connection.capabilities.includes("session.list"));
  await execCommand(command, ["-p", "first task"], { env, cwd, timeout: 10000 });
  const [
    {
      sessions: [item],
    },
  ] = await send(request("sessions", { cwd, query: "first" }));
  assert.equal(item.title, "first task");
  const { persistence } = item;
  const replay = await open("a", persistence, "replay", { model: "test-b", thinkingOption: "low" });
  assert.deepEqual(
    replay.filter((e) => e.item).map((e) => e.item.text),
    ["first task", "reply 1"],
  );
  assert.equal(replay.find((e) => e.config).config.model, "test-a");
  assert.equal(replay.find((e) => e.config).config.thinkingOption, "medium");
  const turn = await prompt("a", "run the tool");
  assert.equal(turn.at(-1).state, "completed");
  assert.equal(turn.filter((e) => e.type === "session.prompt_result").length, 1);
  assert.match(JSON.stringify(requests[1].messages), /first task/);
  assert.match(JSON.stringify(requests[1].messages), /reply 1/);
  assert.ok(turn.some((e) => e.item?.detail?.output?.includes("test-marker")));
  assert.ok(turn.some((e) => e.usage?.inputTokens > 0));
  await send(request("session.close", { sessionId: "a" }));
  const next = await open("b", persistence);
  assert.deepEqual(
    next.filter((e) => e.item?.type === "user_message").map((e) => e.item.text),
    ["first task", "run the tool"],
  );
  assert.ok(next.some((e) => e.item?.text === "reply 3"));
  assert.deepEqual(next.find((e) => e.persistence).persistence, persistence);
  await send(request("session.close", { sessionId: "b" }));
  assert.ok(!(await open("c", persistence, "skip")).some((e) => e.item));
  assert.deepEqual(await readdir(join(home, "sessions")), [persistence.data.sessionId]);
});

test("discover without creating chats, choose model and effort, stop a streamed turn", async (t) => {
  const { home, request, send, open, prompt, events } = await setup(t);
  const [{ catalog }] = await send(request("catalog"));
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ["default", "test-a", "test-b"],
  );
  assert.equal(catalog.modes[0].isUnattended, true);
  assert.ok(!(await readdir(home)).includes("sessions"));
  const opened = await open("new", undefined, "skip", {
    model: "test-b",
    thinkingOption: "low",
    mode: "freehand",
  });
  assert.equal(opened.find((e) => e.config).config.model, "test-b");
  assert.equal(opened.find((e) => e.config).config.thinkingOption, "low");
  await prompt("new", "hello");
  await prompt("new", "wait", (e) => e.item?.text === "waiting");
  await send(request("session.interrupt", { sessionId: "new" }));
  assert.equal(events.filter((e) => e.state === "canceled").length, 1);
  const [{ sessions }] = await send(request("sessions"));
  assert.deepEqual(sessions[0].persistence, opened.find((e) => e.persistence).persistence);
  assert.equal(JSON.parse(await readFile(join(home, "config.json"))).model, "test-a");
});

test("invalid handles, lost sessions and incorrect directories never start new chats", async (t) => {
  const { env, cwd, home, send, request, open } = await setup(t);
  await execCommand(command, ["-p", "original"], { env, cwd, timeout: 10000 });
  const [
    {
      sessions: [item],
    },
  ] = await send(request("sessions"));
  for (const data of [{ sessionId: "../escape" }, {}, { sessionId: "missing" }]) {
    await open("bad", { version: 1, data }, "replay", {}, true);
  }
  await open("bad", item.persistence, "replay", { cwd: home }, true);
  assert.deepEqual(await readdir(join(home, "sessions")), [item.persistence.data.sessionId]);
});
