import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderModel,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";

export const mode = {
  id: "freehand",
  label: "Unattended",
  colorTier: "dangerous",
  permissionTier: "dangerous",
  isUnattended: true,
  description: "FreeHand can run commands and edit files without asking Paseo for approval.",
} as const;

const efforts = ["default", "none", "low", "medium", "high", "xhigh", "max"];
const fallback = { id: "default", label: "FreeHand default" };

export function cliArgs(launch: ProviderLaunch) {
  if (launch.args.at(-1) !== "acp") throw new Error("The FreeHand command must end in acp.");
  return launch.args.slice(0, -1);
}

export async function catalog(launch: ProviderLaunch, signal: AbortSignal): Promise<ProviderCatalog> {
  const args = cliArgs(launch);
  const models = new Map<string, ProviderModel>([[fallback.id, fallback]]);
  const override = launch.env.PASEO_FREEHAND_MODELS;
  if (override !== undefined) {
    for (const id of override
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      models.set(id, { id, label: id });
    }
  } else if (!args.some((a) => /^--api-(base|key-env)(=|$)/.test(a))) {
    // 'freehand models' accepts --provider after the subcommand. Other
    // endpoint overrides aren't respected by the CLI's discovery command.
    const index = args.indexOf("--provider");
    const provider =
      index >= 0 ? args[index + 1] : args.find((a) => a.startsWith("--provider="))?.slice(11);
    try {
      const result = await execCommand(
        launch.command,
        ["models", ...(provider ? ["--provider", provider] : [])],
        { env: launch.env, signal, timeout: 15000, maxBuffer: 1024 * 1024 },
      );
      for (const line of result.stdout.split(/\r?\n/)) {
        const match = /^(\S+)(?:\s+\((.+)\))?$/.exec(line.trim());
        if (match) models.set(match[1], { id: match[1], label: match[2] || match[1] });
      }
    } catch {
      signal.throwIfAborted();
      // A model service without a listing endpoint can still run its configured default.
    }
  }
  return {
    models: [...models.values()],
    defaultModel: fallback.id,
    modes: [mode],
    defaultMode: mode.id,
    thinkingOptions: efforts.map((id) => ({ id, label: id === "default" ? fallback.label : id })),
    defaultThinkingOption: "default",
  };
}

// Paseo's ACP adapter shares the command across sessions but supplies a
// separate environment per open. Keep all values in argv, never shell source.
// exec leaves the FreeHand process directly under the adapter for Stop/close.
const start = `
if [ -n "$PASEO_FH_MODEL" ]; then set -- "$@" "--model=$PASEO_FH_MODEL"; fi
if [ -n "$PASEO_FH_EFFORT" ]; then set -- "$@" "--effort=$PASEO_FH_EFFORT"; fi
unset PASEO_FH_MODEL PASEO_FH_EFFORT
exec "$@" acp
`;

export function acpLaunch(launch: ProviderLaunch): ProviderLaunch {
  return {
    command: "/bin/sh",
    args: ["-c", start, "freehand-for-paseo", launch.command, ...cliArgs(launch)],
    env: { ...launch.env, PASEO_FH_MODEL: "", PASEO_FH_EFFORT: "" },
  };
}

export function acpConfig(config: ProviderSessionConfig, resume: boolean): ProviderSessionConfig {
  const { model, thinkingOption, mode: selected, ...rest } = config;
  if (selected && selected !== mode.id) throw new Error("FreeHand only supports unattended execution.");
  if (!resume && thinkingOption && !efforts.includes(thinkingOption))
    throw new Error("Unknown FreeHand effort.");
  return {
    ...rest,
    env: {
      ...config.env,
      PASEO_FH_MODEL: !resume && model && model !== "default" ? model : "",
      PASEO_FH_EFFORT: !resume && thinkingOption && thinkingOption !== "default" ? thinkingOption : "",
    },
  };
}
