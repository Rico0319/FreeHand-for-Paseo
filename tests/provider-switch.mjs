import { test } from "node:test";
import assert from "node:assert/strict";
import { withDaemon } from "./daemon.mjs";

test("FreeHand → Pi → FreeHand → Codex → FreeHand keeps one Paseo conversation", async () => {
  await withDaemon(async ({ client, id, paseo, requests }) => {
    await client.setAgentModel(id, "gpt-6-fixture");
    await client.setAgentThinkingOption(id, "low");
    await paseo("send", id, "first FreeHand turn");
    assert.equal(requests.at(-1).reasoning_effort, "low");
    assert.ok(!(await client.refreshAgent(id)).historyDiverged);
    let prior = "first FreeHand turn";
    const targets = [
      { provider: "pi", model: "localfixture/pi-fixture" },
      { provider: "freehand", model: "gpt-5-fixture", thinkingOptionId: "high" },
      { provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium" },
      { provider: "freehand", model: "gpt-6-fixture", thinkingOptionId: "low" },
    ];
    for (const [n, target] of targets.entries()) {
      const text = "switch message " + n;
      const start = requests.length;
      // Since Paseo 0.23, switchAgentProvider only switches. Send the prompt
      // and the switch together, as the composer does, on both host versions.
      if (client.hostFeatures?.()?.imperativeProviderSwitch) {
        await client.sendAgentMessage(id, text, {
          providerSwitch: target,
          activeTurnBehavior: "queue",
        });
      } else {
        await client.switchAgentProvider(id, { ...target, text });
      }
      await paseo("wait", id, "--timeout", "15");
      const result = await client.fetchAgent(id);
      assert.ok(result, "missing agent after switch to " + target.provider);
      assert.equal(result.agent.id, id);
      assert.equal(result.agent.provider, target.provider);
      const sent = requests.slice(start).find((r) => JSON.stringify(r).includes(text));
      assert.ok(sent, "missing model request for " + target.provider);
      assert.ok(JSON.stringify(sent).includes(prior), "handoff omitted the prior message");
      if (target.provider === "freehand") {
        assert.equal(sent.model, target.model);
        assert.equal(sent.reasoning_effort, target.thinkingOptionId);
      }
      prior = text;
    }
    assert.ok(!(await client.refreshAgent(id)).historyDiverged);
    const { items } = JSON.parse(await paseo("logs", id, "--json"));
    assert.deepEqual(
      items.filter((i) => i.type === "provider_switch").map((i) => i.toProvider),
      targets.map((t) => t.provider),
    );
    assert.equal(items.filter((i) => i.type === "user_message").length, 6);
    assert.equal(items.filter((i) => i.type === "assistant_message").length, 6);
    const remaining = await client.fetchRecentProviderSessions({ providers: ["freehand"] });
    assert.equal(remaining.entries.length, 0);
  });
});
