import { test } from "node:test";
import assert from "node:assert/strict";
import { Questions } from "../server/questions.ts";

async function setup() {
  const handlers = {};
  const router = new Questions();
  router.register({ addHook: (name, handler) => (handlers[name] = handler) });
  const open = async (overrides = {}) =>
    handlers["agent.open.before"]({
      request: {
        provider: "freehand",
        purpose: "interactive",
        background: false,
        tools: [],
        env: {},
        capabilities: { tools: true, disabledTools: [] },
        ...overrides,
      },
    });
  const tool = (await open()).tools[0];
  function start(id, request) {
    const events = [];
    const sessionId = "runtime-" + id;
    const agent = { id, provider: "freehand" };
    router.open(sessionId, id, (event) => events.push(event));
    router.connect(sessionId, request);
    const turn = (state) => router.observe({ type: "session.turn", sessionId, state });
    turn("started");
    return {
      events,
      turn,
      ask: (title) =>
        tool.execute(
          tool.input.parse({ questions: [{ title, options: ["A", "B"], multiSelect: true }] }),
          { agent, signal: new AbortController().signal },
        ),
      answer: (permissionId, answer) =>
        router.respond({
          type: "session.permission",
          sessionId,
          permissionId,
          response: { behavior: "allow", updatedInput: { answers: { 0: answer } } },
        }),
      close: () => router.close(sessionId),
    };
  }
  return { open, start, tool };
}

test("only interactive foreground FreeHand sessions with Paseo tools get the question tool", async () => {
  const { open, tool } = await setup();
  for (const override of [
    { provider: "pi" },
    { provider: "codex" },
    { background: true },
    { purpose: "history" },
    { capabilities: { tools: false } },
    { capabilities: { tools: true, disabledTools: ["ask_user_question"] } },
  ]) {
    assert.equal(await open(override), undefined);
  }
  assert.equal(tool.name, "ask_user_question");
  assert.equal(tool.input.safeParse({ questions: [] }).success, false);
  assert.equal(tool.input.safeParse({ questions: [{ title: " " }] }).success, false);
});

test("concurrent sessions isolate cards, reject stale replies and clear canceled questions", async () => {
  const { start } = await setup();
  const received = [];
  const a = start("first", async () => assert.fail("canceled"));
  const b = start("second", async (_, payload) => {
    received.push(payload.text);
    return { queued: true };
  });
  a.ask("First?");
  b.ask("Second?");
  const q1 = a.events[0].request,
    q2 = b.events[0].request;
  assert.equal(q2.input.questions[0].multiSelect, true);
  assert.notEqual(q1.id, q2.id);
  assert.equal(b.ask("Duplicate").isError, true);
  await assert.rejects(b.answer(q1.id, "wrong agent"), /pending/);
  a.turn("canceled");
  assert.equal(a.events.at(-1).type, "session.permission_resolved");
  await assert.rejects(a.answer(q1.id, "stale"), /pending/);
  await assert.rejects(b.answer(q2.id, " "), /Missing answer/);
  await b.answer(q2.id, "A, B");
  await assert.rejects(b.answer(q2.id, "duplicate"), /pending/);
  assert.deepEqual(received, ["Answers to your questions:\n\nSecond?\nA, B"]);
  b.ask("Another?");
  const last = b.events.at(-1).request.id;
  b.close();
  await assert.rejects(b.answer(last, "closed"), /pending/);
});
