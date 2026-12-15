import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationLaunch,
  ProviderUpdateCheck,
  ProviderUpdateContext,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { cliArgs, interpreter } from "./catalog.ts";

const github = "https://api.github.com/repos/microsoft/FreeHand/git/ref/heads/main";
const pypi = "https://pypi.org/pypi/freehand-ai/json";
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const release = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);
const manual = "Use the original installer for pinned, source, or custom FreeHand installations.";

// PEP 610 distinguishes Microsoft's Git installer from the PyPI package.
// Return only the release channel and revision, never a private origin URL.
const inspectPackage = String.raw`
import json, sys
from importlib.metadata import distribution
from pathlib import Path

dist = distribution("freehand-ai")
root = Path(sys.prefix)
managed = (root / "uv-receipt.toml").is_file() or (root / "pipx_metadata.json").is_file()
origin = json.loads(dist.read_text("direct_url.json") or "null")
channel, commit = "manual", None
if managed or (dist.read_text("INSTALLER") or "").strip() == "pip":
    if origin is None:
        channel = "pypi"
    elif origin.get("url", "").lower().rstrip("/").removesuffix(".git") == "https://github.com/microsoft/freehand":
        vcs = origin.get("vcs_info", {})
        if vcs.get("vcs") == "git" and vcs.get("requested_revision") in (None, "main", "refs/heads/main"):
            channel, commit = "git", vcs.get("commit_id")
print(json.dumps(dict(channel=channel, commit=commit, managed=managed, version=dist.version)))
`;

const packageInfo = z.object({
  channel: z.enum(["manual", "git", "pypi"]),
  commit: sha.nullable(),
  managed: z.boolean(),
  version: z.string().min(1),
});

async function cliVersion(launch: ProviderInstallationLaunch, signal: AbortSignal) {
  const { stdout } = await execCommand(launch.command, [...cliArgs(launch), "--version"], {
    env: launch.env,
    signal,
    timeout: 5000,
  });
  const version = /^freehand\s+(\S+)$/i.exec(stdout.trim())?.[1];
  if (!version) throw new Error("Unexpected FreeHand version response.");
  return version;
}

async function readPackage(launch: ProviderInstallationLaunch, signal: AbortSignal) {
  const python = await interpreter(launch);
  const { stdout } = await execCommand(python, ["-I", "-c", inspectPackage], {
    env: launch.env,
    timeout: 5000,
    signal,
    maxBuffer: 8192,
  });
  return { ...packageInfo.parse(JSON.parse(stdout)), python };
}

type Installed = Awaited<ReturnType<typeof readPackage>>;

function newer(candidate: string, installed: string) {
  const current = installed.split(".").map(Number);
  for (const [i, n] of candidate.split(".").map(Number).entries()) {
    if (n !== current[i]) return n > current[i];
  }
  return false;
}

async function check(pkg: Installed, signal: AbortSignal): Promise<ProviderUpdateCheck> {
  if (
    pkg.channel === "manual" ||
    (pkg.channel === "git" && !pkg.commit) ||
    (pkg.channel === "pypi" && !release.safeParse(pkg.version).success)
  ) {
    return { status: "unknown", message: manual };
  }
  const git = pkg.channel === "git";
  try {
    const res = await fetch(git ? github : pypi, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      redirect: "error",
      headers: { "User-Agent": "freehand-for-paseo", Accept: "application/json" },
    });
    if (!res.ok) throw new Error("Update service unavailable");
    const data = await res.json();
    if (git) {
      const latest = z.object({ object: z.object({ sha }) }).parse(data).object.sha;
      if (latest !== pkg.commit)
        return {
          status: "available",
          versions: ["main @ " + latest.slice(0, 10)],
          message: "Update the FreeHand CLI from Microsoft’s main branch.",
        };
    } else {
      const latest = z.object({ info: z.object({ version: release }) }).parse(data).info.version;
      if (newer(latest, pkg.version)) return { status: "available", versions: [latest] };
    }
    return { status: "current" };
  } catch {
    signal.throwIfAborted();
    return {
      status: "unknown",
      message: "Could not check " + (git ? "GitHub" : "PyPI") + ". Refresh to retry.",
    };
  }
}

async function upgrade(
  launch: ProviderInstallationLaunch,
  pkg: Installed,
  { signal, report }: ProviderUpdateContext,
) {
  // FreeHand 0.1.5's plain pip updater always switches to Git. Preserve PyPI
  // for pip users. uv and pipx remember their own installation source.
  const pip = !pkg.managed && pkg.channel === "pypi";
  const command = pip ? pkg.python : launch.command;
  const args = pip
    ? ["-I", "-m", "pip", "install", "--upgrade", "freehand-ai"]
    : [...cliArgs(launch), "update"];
  signal.throwIfAborted();
  const child = spawnProcess(command, args, {
    env: { ...launch.env, PIP_NO_INPUT: "1", PYTHONUNBUFFERED: "1", GIT_TERMINAL_PROMPT: "0" },
    stdio: "pipe",
    detached: process.platform !== "win32",
  });
  child.stdin.end();
  for (const type of ["stdout", "stderr"] as const) {
    child[type].setEncoding("utf8").on("data", (text: string) => report({ type, text }));
  }
  // The CLI waits on its installer. Stop both processes on cancellation.
  const stop = () => {
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        /* Already exited or no group. */
      }
    }
    void terminateProcess(child).catch(() => {});
  };
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const code = await done;
    signal.throwIfAborted();
    return code;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export const installation: ProviderInstallation = {
  installUrl: "https://github.com/microsoft/FreeHand#install",
  async inspect({ launch, signal }) {
    if (!launch?.resolved) return { status: "not_installed" };
    try {
      return { status: "installed", version: await cliVersion(launch, signal) };
    } catch {
      throw new Error("Could not run freehand --version. Check the provider command.");
    }
  },
  async checkForUpdates({ launch, signal, installedVersion }) {
    if (!launch?.resolved) return { status: "unknown", message: "FreeHand was not found." };
    try {
      const pkg = await readPackage(launch, signal);
      if (installedVersion && installedVersion !== pkg.version)
        return {
          status: "unknown",
          message: "CLI and Python versions differ. Check PASEO_FREEHAND_PYTHON.",
        };
      return await check(pkg, signal);
    } catch {
      signal.throwIfAborted();
      return { status: "unknown", message: "Could not identify the FreeHand installation. " + manual };
    }
  },
  async update(context) {
    const { launch, signal, report } = context;
    if (!launch?.resolved) return { status: "failed", message: "FreeHand was not found." };
    try {
      const before = await readPackage(launch, signal);
      if (before.version !== (await cliVersion(launch, signal)))
        return {
          status: "failed",
          message: "CLI and Python versions differ. Check PASEO_FREEHAND_PYTHON.",
        };
      const result = await check(before, signal);
      if (result.status === "unknown") return { status: "failed", message: result.message ?? manual };
      if (result.status === "current")
        return { status: "succeeded", message: "FreeHand is already up to date." };
      report({
        type: "message",
        text:
          "Updating FreeHand from " +
          (before.channel === "git" ? "Microsoft’s main branch" : "PyPI") +
          "…\n",
      });
      const code = await upgrade(launch, before, context);
      if (code !== 0)
        return {
          status: "failed",
          message:
            code === null
              ? "FreeHand update interrupted."
              : "FreeHand updater exited with code " + code + ".",
        };
      const after = await readPackage(launch, signal);
      if (
        after.channel !== before.channel ||
        after.version !== (await cliVersion(launch, signal)) ||
        (before.channel === "git"
          ? !after.commit || before.commit === after.commit
          : !release.safeParse(after.version).success || !newer(after.version, before.version))
      ) {
        return {
          status: "failed",
          message:
            "Could not verify an upgrade. Check installer output, version pins and package source.",
        };
      }
      const revision = after.commit ? " (" + after.commit.slice(0, 10) + ")" : "";
      return {
        status: "succeeded",
        message:
          "Updated FreeHand to " + after.version + revision + ". New or reloaded agents use the update.",
      };
    } catch {
      return {
        status: "failed",
        message: signal.aborted
          ? "FreeHand update canceled."
          : "Could not run or verify the FreeHand updater. Check the installation and PATH.",
      };
    }
  },
};
