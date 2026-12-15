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
export async function withDaemon(check, commandFor) {
  const f = await fixture(commandFor);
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
        daemon: { listen, mcp: { injectIntoAgents: true }, relay: { enabled: false } },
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
      localCredential: async () =>
        (await readFile(join(paseoHome, "local-credential"), "utf8")).trim(),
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
    return await check({ id, client, paseo, run, ...f });
  } catch (error) {
    if (started) console.error((await paseo("plugin", "logs", "freehand-for-paseo")).slice(-1100));
    throw error;
  } finally {
    await client?.close();
    if (started) await paseo("daemon", "stop");
    await f.close();
  }
}
