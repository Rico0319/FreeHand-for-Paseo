import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { PROVIDER_CAPABILITIES, ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { createProvider } from "../server/provider.ts";
import { fixture } from "./fixture.mjs";

const command = process.env.FREEHAND_BIN || "freehand";

async function providerFixture(t) {
  const f = await fixture();
  const connections = [];
  // A controller can still write a checkpoint after a turn is interrupted.
  t.after(async () => {
    try {
      await Promise.all(connections.map((connection) => connection.close()));
    } finally {
      await f.close();
    }
  });
  return { ...f, connections };
}

async function setup(t, existing) {
  const f = existing ?? (await providerFixture(t));
  const registration = createProvider();
  const launch = { command, args: [], env: { ...f.env } };
  const connection = await registration.connect({
    launch,
    versions: [1],
    capabilities: PROVIDER_CAPABILITIES,
  });
  f.connections.push(connection);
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
  const usage = turn.find((e) => e.type === "session.usage").usage;
  assert.equal(usage.contextWindowUsedTokens, 24);
  assert.equal(usage.contextWindowMaxTokens, 128000);
  await send(request("session.close", { sessionId: "a" }));
  const next = await open("b", persistence);
  assert.deepEqual(next.find((e) => e.type === "session.usage").usage, usage);
  assert.deepEqual(
    next.filter((e) => e.item?.type === "user_message").map((e) => e.item.text),
    ["first task", "run the tool"],
  );
  const live = turn.find((e) => e.item?.type === "user_message").item;
  assert.equal(next.find((e) => e.item?.text === "run the tool").item.messageId, live.messageId);
  assert.notEqual(live.messageId, live.clientMessageId);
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

test("switch models and effort between prompts, isolate defaults, persist and replay", async (t) => {
  const { home, request, send, open, prompt, requests, connection } = await setup(t);
  assert.ok(connection.capabilities.includes("session.configure"));
  const before = await readFile(join(home, "config.json"), "utf8");
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({
      efforts: {
        "127.0.0.1": {
          "gpt-6-fixture": "low high",
          "gpt-5-fixture": "none medium high",
          "test-b": "",
        },
      },
    }),
  );
  const first = await open("a", undefined, "skip", {
    model: "gpt-5-fixture",
    thinkingOption: "medium",
  });
  const persistence = first.find((e) => e.persistence).persistence;
  await open("b", undefined, "skip", { model: "gpt-5-fixture", thinkingOption: "medium" });
  const change = async (changes, fail = false) => {
    const result = await send(
      request("session.configure", { sessionId: "a", changes }),
      undefined,
      fail,
    );
    if (fail) return result.at(-1).error;
    assert.equal(result.at(-1).type, "request.completed");
    return result.find((e) => e.config).config;
  };
  await prompt("a", "My project is River");
  const switched = await change({ model: "gpt-6-fixture" });
  assert.equal(switched.model, "gpt-6-fixture");
  assert.equal(switched.thinkingOption, "high");
  assert.deepEqual(
    switched.thinkingOptions.map((e) => e.id),
    ["low", "high"],
  );
  await change({ thinkingOption: "low" });
  await change({ thinkingOption: "max" }, true);
  await prompt("a", "What is my project?");
  await prompt("b", "unrelated");
  assert.match(JSON.stringify(requests[1].messages), /My project is River/);
  assert.deepEqual(
    requests.map((r) => [r.model, r.reasoning_effort]),
    [
      ["gpt-5-fixture", "medium"],
      ["gpt-6-fixture", "low"],
      ["gpt-5-fixture", "medium"],
    ],
  );
  assert.equal(await readFile(join(home, "config.json"), "utf8"), before);
  await send(request("session.close", { sessionId: "a" }));
  const reopened = await open("a", persistence);
  assert.deepEqual(reopened.find((e) => e.persistence).persistence, persistence);
  const saved = reopened.find((e) => e.config).config;
  assert.equal(saved.model, "gpt-6-fixture");
  assert.equal(saved.thinkingOption, "low");
  assert.equal((await change({ thinkingOption: null })).thinkingOption, "high");
  assert.deepEqual((await change({ model: "test-b" })).thinkingOptions, []);
  assert.equal((await change({ model: null })).model, "test-a");
});

test("reconfigure an imported session and reject changes while a turn runs", async (t) => {
  const { home, env, cwd, request, send, open, prompt, requests } = await setup(t);
  await execCommand(command, ["-p", "initial CLI task"], { cwd, env, timeout: 10000 });
  const [
    {
      sessions: [item],
    },
  ] = await send(request("sessions"));
  const replay = await open("imported", item.persistence);
  assert.ok(replay.find((e) => e.capabilities).capabilities.includes("session.configure"));
  const change = (changes, fail = false) =>
    send(request("session.configure", { sessionId: "imported", changes }), undefined, fail);
  await change({ model: "gpt-6-fixture", thinkingOption: "high" });
  await prompt("imported", "wait", (e) => e.item?.text === "waiting");
  const failed = await change({ thinkingOption: "low" }, true);
  assert.match(failed.at(-1).error.message, /current turn/);
  await send(request("session.interrupt", { sessionId: "imported" }));
  await prompt("imported", "continue");
  assert.equal(requests.at(-1).model, "gpt-6-fixture");
  assert.equal(requests.at(-1).reasoning_effort, "high");
  assert.match(JSON.stringify(requests.at(-1).messages), /initial CLI task/);
  assert.deepEqual(await readdir(join(home, "sessions")), [item.persistence.data.sessionId]);
});

test("stable IDs through silent resume, attachments and consecutive interrupted prompts", async (t) => {
  const first = await setup(t);
  const sid = (await first.open("one")).find((e) => e.persistence).persistence;
  const text = "hello\n\nworld";
  const sent = await first.send(
    {
      type: "session.prompt",
      sessionId: "one",
      prompt: {
        clientMessageId: "given",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "hello" },
            { type: "text", text: "world" },
            {
              type: "image",
              mimeType: "image/png",
              data: (await readFile(new URL("../assets/icon.png", import.meta.url))).toString(
                "base64",
              ),
            },
          ],
        },
      },
    },
    (e) => e.state === "completed",
  );
  const live = sent.find((e) => e.item?.type === "user_message").item;
  assert.equal(live.text, text);
  assert.equal(live.clientMessageId, "given");
  assert.match(JSON.stringify(first.requests.at(-1).messages), /image_url/);
  await first.connection.close();

  const path = join(first.home, "sessions", sid.data.sessionId, "log", "journal.jsonl");
  const rows = [
    { kind: "user", text: "same" },
    { kind: "interrupt" },
    { kind: "user", text: "same" },
    { kind: "interrupt" },
  ];
  await writeFile(path, rows.map((e) => JSON.stringify(e) + "\n").join(""), { flag: "a" });
  const second = await setup(t, first);
  const read = (events) =>
    events
      .filter((e) => e.item?.type === "user_message")
      .map((e) => [e.item.messageId, e.item.text]);
  const before = read(await second.open("two", sid));
  assert.deepEqual(before[0], [live.messageId, text]);
  assert.deepEqual(
    before.map((x) => x[1]),
    [text, "same", "same"],
  );
  assert.equal(new Set(before.map((x) => x[0])).size, 3);
  await second.send(second.request("session.close", { sessionId: "two" }));
  assert.deepEqual(read(await second.open("three", sid, "skip")), []);
  const extra = read(await second.prompt("three", "another"));
  await second.connection.close();
  const last = await setup(t, first);
  assert.deepEqual(read(await last.open("four", sid)), [...before, ...extra]);
});

test("a direct session does not need FreeHand's ACP server or an ACP probe", async (t) => {
  const f = await providerFixture(t);
  const shim = join(f.home, "python");
  const { interpreter } = await import("../server/catalog.ts");
  const python = await interpreter({ command, args: [], env: f.env });
  await writeFile(
    shim,
    `#!/bin/sh
shift 2
exec "${python}" -I -c 'import sys; sys.modules["freehand.acp"] = None; code = sys.argv.pop(1); exec(code)' "$@"
`,
    { mode: 0o700 },
  );
  f.env.PASEO_FREEHAND_PYTHON = shim;
  const direct = await setup(t, f);
  await direct.send(direct.request("catalog"));
  await direct.open("without-acp");
  assert.equal((await direct.prompt("without-acp", "hello")).at(-1).state, "completed");
});

test("toggle fast_mode maps to service_tier priority on openai-responses sessions", async (t) => {
  const { home, request, send, open, prompt, requests } = await setup(t);
  const configPath = join(home, "config.json");
  const initialConfig = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...initialConfig, provider: "openai-responses" }));
  const before = await readFile(configPath, "utf8");
  const opened = await open("fast", undefined, "skip", { providerOptions: { fast_mode: true } });
  const persistence = opened.find((e) => e.persistence).persistence;
  const initialState = opened.find((e) => e.config).config;
  assert.equal(initialState.controls[0].key, "fast_mode");
  assert.equal(initialState.controls[0].icon, "Zap");
  assert.equal(initialState.providerOptions.fast_mode, true);
  await prompt("fast", "hello");
  assert.equal(requests.at(-1).service_tier, "priority");
  const configure = async (changes, fail = false) => {
    const result = await send(
      request("session.configure", { sessionId: "fast", changes }),
      undefined,
      fail,
    );
    if (fail) return result.at(-1).error;
    return result.find((e) => e.config).config;
  };
  assert.equal((await configure({ providerOptions: { fast_mode: false } })).providerOptions.fast_mode, false);
  await prompt("fast", "normal");
  assert.equal(requests.at(-1).service_tier, undefined);
  assert.equal((await configure({ providerOptions: { fast_mode: true } })).providerOptions.fast_mode, true);
  await send(request("session.close", { sessionId: "fast" }));
  const reopened = await open("fast-reopened", persistence);
  assert.equal(reopened.find((e) => e.config).config.providerOptions.fast_mode, true);
  await send(request("session.close", { sessionId: "fast-reopened" }));
  const reset = await open("fast-reset", persistence);
  assert.equal(reset.find((e) => e.config).config.providerOptions.fast_mode, true);
  const resetRes = await send(
    request("session.configure", {
      sessionId: "fast-reset",
      changes: { providerOptions: { fast_mode: null } },
    }),
  );
  assert.equal(resetRes.find((e) => e.config).config.providerOptions.fast_mode, false);
  await send(
    request("session.configure", {
      sessionId: "fast-reset",
      changes: { providerOptions: { unknown: true } },
    }),
    undefined,
    true,
  );
  await send(
    request("session.configure", {
      sessionId: "fast-reset",
      changes: { providerOptions: { fast_mode: "yes" } },
    }),
    undefined,
    true,
  );
  assert.equal(await readFile(configPath, "utf8"), before);
});
