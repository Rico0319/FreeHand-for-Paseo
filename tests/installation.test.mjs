import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider } from "../server/provider.ts";

const { installation } = createProvider();
const main = "a".repeat(40);
const git = (id, revision) => ({
  url: "https://github.com/microsoft/FreeHand",
  vcs_info: { vcs: "git", commit_id: id, requested_revision: revision },
});

// Exercise the real metadata probe without installing packages or contacting
// a registry. Only the disposable CLI's update subcommand can mutate this tree.
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "freehand-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("python3", ["-I", "-m", "venv", "--without-pip", root]);
  const python = join(root, "bin", "python");
  const site = execFileSync(
    python,
    ["-I", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
    { encoding: "utf8" },
  ).trim();
  const dist = join(site, "freehand_ai-0.1.9.dist-info");
  await mkdir(dist);
  await writeFile(join(dist, "METADATA"), "Name: freehand-ai\nVersion: 0.1.9\n");
  await writeFile(join(root, "uv-receipt.toml"), "");
  const command = join(root, "bin", "freehand");
  const log = join(root, "ran");
  await writeFile(
    command,
    `#!${python}
import os,sys,pathlib
dist=pathlib.Path(os.environ["DIST"])
assert sys.argv[1:3] == ["--provider","openai-responses"]
if sys.argv[3:] == ["--version"]:
    print("freehand", (dist/"METADATA").read_text().split("Version: ")[1].strip())
elif sys.argv[3:] == ["update"]:
    pathlib.Path(os.environ["LOG"]).touch()
    print("installer started",flush=True)
    print("progress",file=sys.stderr)
    if os.getenv("FAIL"): sys.exit(7)
    if os.getenv("WAIT"):
        import time
        time.sleep(30)
    if os.getenv("NEW"):
        (dist/"METADATA").write_text("Name: freehand-ai\\nVersion: "+os.environ["NEW"]+"\\n")
else:
    sys.exit(8)
`,
    { mode: 0o700 },
  );
  const events = [];
  const context = {
    signal: new AbortController().signal,
    launch: {
      resolved: true,
      command,
      args: ["--provider", "openai-responses", "acp"],
      env: { DIST: dist, LOG: log },
    },
    report: (event) => events.push(event),
  };
  const url = join(dist, "direct_url.json");
  const origin = (spec) => writeFile(url, JSON.stringify(spec));
  const service = t.mock.method(globalThis, "fetch", async (input) => {
    if (input === "https://api.github.com/repos/microsoft/FreeHand/git/ref/heads/main")
      return Response.json({ object: { sha: main } });
    if (input === "https://pypi.org/pypi/freehand-ai/json")
      return Response.json({ info: { version: "0.1.10" } });
    throw new Error("Unexpected URL");
  });
  return { context, events, log, origin, service, dist, site, root };
}

test("PyPI version check is numeric, read-only, and followed by a verified update", async (t) => {
  const { context, events, log } = await setup(t);
  assert.deepEqual(await installation.inspect(context), { status: "installed", version: "0.1.9" });
  assert.deepEqual(await installation.checkForUpdates(context), {
    status: "available",
    versions: ["0.1.10"],
  });
  await assert.rejects(access(log), { code: "ENOENT" });
  context.launch.env.NEW = "0.1.10";
  assert.equal((await installation.update(context)).status, "succeeded");
  assert.ok(events.some((e) => e.type === "stdout" && e.text.includes("installer started")));
  assert.ok(events.some((e) => e.type === "stderr" && e.text.includes("progress")));
  assert.equal((await installation.checkForUpdates(context)).status, "current");
});

test("Git builds detect new commits even at the same version and respect explicit pins", async (t) => {
  const { context, origin, service, log } = await setup(t);
  await origin(git(main));
  assert.equal((await installation.checkForUpdates(context)).status, "current");
  await origin(git("b".repeat(40), "main"));
  const result = await installation.checkForUpdates(context);
  assert.equal(result.status, "available");
  assert.match(result.versions[0], /aaaaaaaaaa/);
  await origin(git("b".repeat(40), "v0.1.9"));
  assert.equal((await installation.checkForUpdates(context)).status, "unknown");
  assert.equal((await installation.update(context)).status, "failed");
  await origin({ url: "file:///private/checkout", dir_info: { editable: true } });
  assert.equal((await installation.update(context)).status, "failed");
  assert.equal(service.mock.callCount(), 2);
  await assert.rejects(access(log), { code: "ENOENT" });
});

test("an offline registry, unexpected versions and missing binaries never report current", async (t) => {
  const { context, service } = await setup(t);
  for (const res of [
    new Response(null, { status: 503 }),
    Response.json({ info: { version: "not-a-version" } }),
  ]) {
    service.mock.mockImplementationOnce(async () => res);
    assert.equal((await installation.checkForUpdates(context)).status, "unknown");
  }
  context.launch.resolved = false;
  assert.equal((await installation.inspect(context)).status, "not_installed");
  assert.equal((await installation.update(context)).status, "failed");
});

test("surface failures, no-op installers and cancellation", async (t) => {
  const { context } = await setup(t);
  context.launch.env.FAIL = "1";
  assert.match((await installation.update(context)).message, /code 7/);
  delete context.launch.env.FAIL;
  assert.match((await installation.update(context)).message, /verify/);
  context.launch.env.WAIT = "1";
  const controller = new AbortController();
  const canceled = await installation.update({
    ...context,
    signal: controller.signal,
    report: (e) => {
      if (e.type === "stdout") controller.abort();
    },
  });
  assert.equal(canceled.status, "failed");
  assert.match(canceled.message, /canceled/);
});

test("pip installations from PyPI stay on the package index", async (t) => {
  const { context, dist, site, root, log } = await setup(t);
  await rm(join(root, "uv-receipt.toml"));
  await writeFile(join(dist, "INSTALLER"), "pip");
  await writeFile(
    join(site, "pip.py"),
    `import sys,os,pathlib
p=pathlib.Path(os.environ["DIST"])
(p/"args").write_text(" ".join(sys.argv[1:]))
(p/"METADATA").write_text("Name: freehand-ai\\nVersion: 0.1.10\\n")`,
  );
  assert.equal((await installation.update(context)).status, "succeeded");
  assert.equal(await readFile(join(dist, "args"), "utf8"), "install --upgrade freehand-ai");
  await assert.rejects(access(log), { code: "ENOENT" });
});
