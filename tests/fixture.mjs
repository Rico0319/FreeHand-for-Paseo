import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

// A local Chat Completions service, including a real streamed shell invocation.
export async function fixture(commandFor) {
  const home = await mkdtemp(join(tmpdir(), "paseo-freehand-"));
  const cwd = join(home, "project with spaces");
  await mkdir(cwd);
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ data: [{ id: "test-a" }, { id: "test-b" }] }));
    }
    if (req.method !== "POST") {
      res.writeHead(404);
      return res.end();
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    if (!text || !text.startsWith("{")) {
      res.writeHead(400);
      return res.end();
    }
    const request = JSON.parse(text);
    requests.push(request);
    if (req.url.endsWith("/responses")) {
      const id = "resp_" + requests.length;
      const item = {
        type: "message",
        id: "msg_" + requests.length,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Codex fixture reply", annotations: [] }],
      };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id, status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [item],
            usage: { input_tokens: 24, output_tokens: 8, total_tokens: 32 },
          },
        },
      ])
        res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      return res.end();
    }
    if (!request.messages) {
      res.writeHead(404);
      return res.end();
    }
    const last = request.messages.at(-1);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function send(delta, finish_reason = null) {
      res.write(
        "data: " +
          JSON.stringify({
            model: request.model,
            choices: [{ index: 0, delta, finish_reason }],
            usage: { prompt_tokens: 24, completion_tokens: 8 },
          }) +
          "\n\n",
      );
    }
    if (last.content?.endsWith?.("wait")) {
      send({ content: "waiting" });
      return;
    }
    const command =
      commandFor?.(request) ??
      (last.content?.trim?.().endsWith("run the tool") ? "printf test-marker" : null);
    if (command) {
      const args = JSON.stringify({ command, description: "Test shell" });
      send(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_" + requests.length,
              type: "function",
              function: { name: "bash", arguments: args },
            },
          ],
        },
        "tool_calls",
      );
    } else {
      send({ content: "reply " });
      send({ content: String(requests.length) }, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    HOME: home,
    FREEHAND_HOME: home,
    PATH: process.env.PATH,
    TEST_KEY: "loopback-only",
    NO_PROXY: "127.0.0.1",
  };
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      provider: "openai-chat",
      model: "test-a",
      context_window: 128000,
      api_base: "http://127.0.0.1:" + server.address().port + "/v1",
      api_key_env: "TEST_KEY",
      retry_budget_s: 0,
      session_titles: "off",
      reasoning_effort: "medium",
    }),
  );
  return {
    home,
    cwd,
    env,
    requests,
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    async close() {
      server.closeAllConnections();
      server.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
