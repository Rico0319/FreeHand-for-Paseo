import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { discovery } from "./bridge.ts";
import { native } from "./native.ts";

export const mode = {
  id: "freehand",
  label: "Unattended",
  colorTier: "dangerous",
  permissionTier: "dangerous",
  isUnattended: true,
  description: "FreeHand can run commands and edit files without asking Paseo for approval.",
} as const;

const effort = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
const optionsSchema = z.object({ fast_mode: z.boolean().nullable().optional() }).strict();
const inventory = z.object({
  scope: z.string(),
  models: z
    .array(z.object({ id: z.string().min(1), label: z.string(), efforts: z.array(effort) }))
    .min(1),
});

export function cliArgs(launch: ProviderLaunch) {
  // Accept provider command overrides saved by v0.3.0 and earlier.
  return launch.args.at(-1) === "acp" ? launch.args.slice(0, -1) : launch.args;
}

// Keep the path in the shebang intact. Resolving a venv's Python symlink
// would silently select the system interpreter and lose FreeHand's modules.
export async function interpreter({ command, env }: ProviderLaunch) {
  if (env.PASEO_FREEHAND_PYTHON) {
    if (!isAbsolute(env.PASEO_FREEHAND_PYTHON))
      throw new Error("Use an absolute PASEO_FREEHAND_PYTHON path.");
    return env.PASEO_FREEHAND_PYTHON;
  }
  const paths = isAbsolute(command)
    ? [command]
    : (env.PATH || "")
        .split(":")
        .filter(isAbsolute)
        .map((dir) => join(dir, command));
  for (const path of paths) {
    const file = await open(path, "r").catch(() => undefined);
    if (!file) continue;
    try {
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await file.read(buffer);
      const match = /^#!\s*(\/[^\s]+\/python[\d.]*)\s*$/m.exec(
        buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0],
      );
      if (match) return match[1];
      break;
    } finally {
      await file.close();
    }
  }
  throw new Error("Set PASEO_FREEHAND_PYTHON to the Python interpreter that imports freehand.");
}

export async function pythonLaunch(launch: ProviderLaunch): Promise<ProviderLaunch> {
  return {
    command: await interpreter(launch),
    args: ["-I", "-c", native, ...cliArgs(launch)],
    env: {
      ...launch.env,
      PASEO_FH_MODEL: "",
      PASEO_FH_EFFORT: "",
      PASEO_FH_FAST: "",
      PASEO_FH_CATALOG: "",
    },
  };
}

export async function catalog(
  runtime: ProviderLaunch,
  signal: AbortSignal,
): Promise<{ catalog: ProviderCatalog; choices: string }> {
  const args = ["-I", "-c", discovery, ...runtime.args.slice(3)];
  // Do not expose process arguments, stderr, or credentials in provider errors.
  const { stdout } = await execCommand(runtime.command, args, {
    env: runtime.env,
    signal,
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
  }).catch(() => {
    throw new Error(
      "FreeHand model discovery failed. Check the Python installation and FreeHand connection.",
    );
  });
  const result = inventory.parse(JSON.parse(stdout));
  const models = result.models.map(({ id, label, efforts }) => ({
    id,
    label,
    thinkingOptions: efforts.length
      ? [{ id: "default", label: "FreeHand default" }, ...efforts.map((id) => ({ id, label: id }))]
      : [],
    defaultThinkingOptionId: efforts.length ? "default" : undefined,
  }));
  const choices = JSON.stringify({
    scope: result.scope,
    ids: models.map((m) => m.id).filter((id) => id !== "default"),
  });
  return {
    catalog: { models, defaultModel: "default", modes: [mode], defaultMode: mode.id },
    choices: Buffer.byteLength(choices) < 64000 ? choices : "",
  };
}

export function sessionConfig(
  config: ProviderSessionConfig,
  resume: boolean,
  choices: string,
): ProviderSessionConfig {
  const { model, thinkingOption, mode: selected, providerOptions, ...rest } = config;
  if (selected && selected !== mode.id)
    throw new Error("FreeHand only supports unattended execution.");
  if (
    !resume &&
    thinkingOption &&
    thinkingOption !== "default" &&
    !effort.safeParse(thinkingOption).success
  )
    throw new Error("Unknown FreeHand effort.");
  const parsedOptions = optionsSchema.safeParse(providerOptions ?? {});
  if (!parsedOptions.success) throw new Error("Unsupported FreeHand option.");
  const fast = parsedOptions.data.fast_mode;
  return {
    ...rest,
    providerOptions,
    env: {
      ...config.env,
      PASEO_FH_CATALOG: choices,
      PASEO_FH_MODEL: !resume && model && model !== "default" ? model : "",
      PASEO_FH_EFFORT:
        !resume && thinkingOption && thinkingOption !== "default" ? thinkingOption : "",
      PASEO_FH_FAST: !resume && typeof fast === "boolean" ? (fast ? "1" : "0") : "",
    },
  };
}
