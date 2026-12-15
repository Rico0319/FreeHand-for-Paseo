import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDaemon } from "./daemon.mjs";

const ask = `freehand mcp call paseo ask_user_question '{"questions":[{"title":"选择格式？","options":["PDF","Markdown"]},{"title":"附注？"}]}'`;
const permission = {
  behavior: "allow",
  updatedInput: { answers: { 0: "Markdown", 1: "保留原图" } },
};
const answer = "Answers to your questions:\n\n选择格式？\nMarkdown\n\n附注？\n保留原图";

async function until(fn) {
  for (let i = 0; i < 120; i++) {
    const result = await fn();
    if (result) return result;
    await delay(75);
  }
  assert.fail("Timed out waiting for question or response");
}
const hasFile = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

test("keep working with a question open and steer the current turn once", async () => {
  await withDaemon(
    async ({ client, id, paseo, requests, cwd }) => {
      await paseo("send", "--no-wait", id, "ask now");
      await until(() => hasFile(join(cwd, "independent")));
      const { agent } = await client.fetchAgent(id);
      assert.equal(agent.status, "running");
      assert.equal(agent.pendingPermissions.length, 1);
      const q = agent.pendingPermissions[0];
      assert.equal(q.kind, "question");
      assert.equal(q.input.questions[0].options[1].label, "Markdown");
      assert.equal(q.input.questions[0].isOther, true);
      assert.equal(q.input.questions[1].options.length, 0);
      assert.match(requests[1].messages[0].content, /ask_user_question/);
      assert.deepEqual(
        requests[1].tools.map((t) => t.function.name),
        ["bash"],
      );
      await client.respondToPermissionAndWait(id, q.id, permission, 5000);
      await writeFile(join(cwd, "release"), "ok");
      await paseo("wait", id, "--timeout", "10");
      assert.equal(requests.length, 4);
      assert.equal(
        requests.at(-1).messages.filter((m) => m.role === "user" && m.content === answer).length,
        1,
      );
      const { items } = JSON.parse(await paseo("logs", id, "--json"));
      assert.equal(items.filter((i) => i.type === "user_message" && i.text === answer).length, 1);
      assert.equal((await client.fetchAgent(id)).agent.pendingPermissions.length, 0);
      assert.ok(!(await client.refreshAgent(id)).historyDiverged);
    },
    (r) => {
      const last = r.messages.at(-1).content;
      if (last?.trim().endsWith("ask now")) return ask;
      if (
        r.messages.some((m) => m.role === "tool" && m.content.includes("sent asynchronously")) &&
        r.messages.filter((m) => m.role === "tool").length === 1
      )
        return "touch independent; for i in {1..200}; do test -f release && break; sleep 0.05; done";
    },
  );
});

test("keep the question after completion, start one follow-up on answer and none on dismissal", async () => {
  await withDaemon(
    async ({ client, id, paseo, requests }) => {
      const askAgain = async () => {
        await paseo("send", "--no-wait", id, "ask now");
        return until(async () => {
          const { agent } = await client.fetchAgent(id);
          return agent.status === "idle" && agent.pendingPermissions[0];
        });
      };
      const q = await askAgain();
      assert.equal(requests.length, 3);
      await client.respondToPermissionAndWait(
        id,
        q.id,
        {
          behavior: "allow",
          updatedInput: { answers: { "Question 1": "Markdown", "Question 2": "保留原图" } },
        },
        5000,
      );
      await until(() => requests.length >= 4);
      await paseo("wait", id, "--timeout", "10");
      assert.equal(requests.length, 4);
      assert.equal(requests.at(-1).messages.at(-1).content, answer);
      const second = await askAgain();
      assert.notEqual(second.id, q.id);
      await client.respondToPermissionAndWait(id, second.id, { behavior: "deny" }, 5000);
      assert.equal((await client.fetchAgent(id)).agent.pendingPermissions.length, 0);
      assert.ok(!(await client.refreshAgent(id)).historyDiverged);
      assert.equal(requests.length, 6);
    },
    (r) => (r.messages.at(-1).content?.trim().endsWith("ask now") ? ask : undefined),
  );
});
