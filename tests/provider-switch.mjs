import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import { fixture } from "./fixture.mjs";

async function unusedAddress() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return "127.0.0.1:" + port;
}

// Use an isolated, loopback-only daemon and real provider executables. The
// test account has no credentials. All three models point to the same stub.
test("FreeHand → Pi → FreeHand → Codex → FreeHand keeps one Paseo conversation", async () => {
  const f = await fixture();
  const { home, baseUrl, cwd, requests } = f;
  const paseoHome = join(home, "paseo"),
    pi = join(home, "pi"),
    codex = join(home, "codex");
  const env = {
    ...f.env,
    PASEO_HOME: paseoHome,
    PI_CODING_AGENT_DIR: pi,
    CODEX_HOME: codex,
    PI_SKIP_VERSION_CHECK: "1",
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: "loopback-only",
  };
  const run = async (command, ...args) =>
    (await promisify(execFile)(command, args, { env, cwd, timeout: 30000 })).stdout;
  const paseo = (...args) => run("paseo", "--home", paseoHome, ...args);
  const listen = await unusedAddress();
  let client,
    started = false;
  try {
    for (const dir of [paseoHome, pi, codex]) await mkdir(dir);
    await writeFile(
      join(pi, "models.json"),
      JSON.stringify({
        providers: {
          localfixture: {
            api: "openai-completions",
            baseUrl,
            apiKey: "loopback-only",
            models: [
              {
                id: "pi-fixture",
                name: "Pi fixture",
                reasoning: false,
                input: ["text"],
                contextWindow: 200000,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      join(codex, "config.toml"),
      `model_provider = "fixture"
model = "gpt-5.4"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Codex fixture"
base_url = "${baseUrl}"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`,
    );
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { listen, relay: { enabled: false } },
        pluginsEnabled: true,
        agents: {
          providers: {
            freehand: {
              env: {
                FREEHAND_HOME: home,
                TEST_KEY: env.TEST_KEY,
                PASEO_FREEHAND_MODELS: "test-a,gpt-6-fixture,gpt-5-fixture",
              },
            },
            pi: { env: { PI_CODING_AGENT_DIR: pi } },
            codex: { env: { CODEX_HOME: codex, OPENAI_BASE_URL: baseUrl } },
          },
        },
      }),
    );
    await run("freehand", "-p", "original CLI context");
    await paseo("daemon", "start", "--timeout", "15");
    started = true;
    await paseo("plugin", "install", process.cwd());
    await paseo("provider", "models", "freehand");
    client = createHostClient(listen, {
      clientId: crypto.randomUUID(),
      clientType: "cli",
      reconnect: { enabled: false },
      localCredential: async () => (await readFile(join(paseoHome, "local-credential"), "utf8")).trim(),
    });
    await client.connect();
    const {
      entries: [entry],
    } = await client.fetchRecentProviderSessions({ providers: ["freehand"] });
    const { id } = await client.importAgent({
      providerId: "freehand",
      providerHandleId: entry.providerHandleId,
      cwd,
    });
    await client.setAgentModel(id, "gpt-6-fixture");
    await client.setAgentThinkingOption(id, "low");
    await paseo("send", id, "first FreeHand turn");
    assert.equal(requests.at(-1).reasoning_effort, "low");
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
      const result = await client.switchAgentProvider(id, { ...target, text });
      assert.equal(result.agent.id, id);
      assert.equal(result.agent.provider, target.provider);
      await paseo("wait", id, "--timeout", "15");
      const sent = requests.slice(start).find((r) => JSON.stringify(r).includes(text));
      assert.ok(sent, "missing model request for " + target.provider);
      assert.ok(JSON.stringify(sent).includes(prior), "handoff omitted the prior message");
      if (target.provider === "freehand") {
        assert.equal(sent.model, target.model);
        assert.equal(sent.reasoning_effort, target.thinkingOptionId);
      }
      prior = text;
    }
    await paseo("agent", "reload", id);
    const { items } = JSON.parse(await paseo("logs", id, "--json"));
    assert.deepEqual(
      items.filter((i) => i.type === "provider_switch").map((i) => i.toProvider),
      targets.map((t) => t.provider),
    );
    assert.equal(items.filter((i) => i.type === "user_message").length, 6);
    assert.equal(items.filter((i) => i.type === "assistant_message").length, 6);
    const remaining = await client.fetchRecentProviderSessions({ providers: ["freehand"] });
    assert.equal(remaining.entries.length, 0);
  } finally {
    await client?.close();
    if (started) await paseo("daemon", "stop");
    await f.close();
  }
});
