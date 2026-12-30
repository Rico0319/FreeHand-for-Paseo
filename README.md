<p align="center"><img src="assets/icon.png" alt="FreeHand" width="88" height="88"></p>

# FreeHand for Paseo

Continue a [Microsoft FreeHand](https://github.com/microsoft/FreeHand) conversation in [Paseo](https://paseo.sh), or start one from the composer. Change the model or reasoning effort between turns while keeping the same FreeHand session. This is an independent community provider.

> **Unattended execution.** FreeHand 0.1.5 can run commands, edit files and call MCP tools with the daemon account’s access without a Paseo approval prompt. Use trusted projects and servers. The model service receives prompts and tool results.

## Install on the daemon host

Use Paseo 0.21.3 or later on Linux or macOS. Tested on Linux with FreeHand 0.1.5. Install the [FreeHand CLI](https://github.com/microsoft/FreeHand#install) in a Python environment such as uv or pipx. Configure a model connection or run `freehand login` as the daemon user.

Enable trusted plugins in Paseo. If you already use another FreeHand plugin, disable it before enabling this one. Both would claim the same provider ID, `freehand`.

```sh
freehand --version
paseo plugin install git:Rico0319/FreeHand-for-Paseo
paseo plugin ls freehand-for-paseo
paseo provider diagnostic freehand
```

Select **FreeHand** in the composer. Paseo supplies the runtime libraries and compiles the TypeScript entry. No package install or build step runs on the host.

## Update the FreeHand CLI

Open **Settings → Providers → FreeHand → Installation**. Paseo shows the installed version and checks for updates. Use **Refresh** to bypass the cached result. For installations tracking Microsoft’s Git main branch, the plugin compares commit IDs, so a change can appear even when the version number stays the same. For stable package installs, it compares the installed version with the latest release on PyPI.

Select **Update** to download and install the CLI on the daemon host. The plugin checks again, runs the installer only when an update is available, streams its output to Paseo and verifies the resulting version or revision. New agents use the updated CLI. Finish any active work before updating and reload existing agents when you want them to use the new version.

- For uv tool and pipx installs, the plugin invokes `freehand update`. Keep the original installer on the daemon’s PATH.
- For ordinary pip installs from PyPI, the plugin runs the environment’s Python with `-I -m pip install --upgrade freehand-ai` to stay on PyPI. For pip installs of Microsoft’s Git main branch, it uses `freehand update`.
- For a source checkout, pinned Git revision, fork or unrecognized installer, use your original installation method. Private package indexes and version pins may prevent an upgrade. If the network check fails, Paseo reports the failure and leaves the installation untouched.

This action updates the **FreeHand CLI**. Update the Paseo plugin separately under **Settings → Plugins**. The plugin does not install missing software automatically.

## Continue a conversation

1. Finish any running turn in the original FreeHand client.
2. Choose **Import session** in Paseo. Search by session title or FreeHand ID. A workspace picker only shows chats for that working directory. Use the original folder or the host-wide picker.
3. Select the FreeHand entry. Paseo loads the conversation and stores its timeline. Sending a message continues the same FreeHand session. Paseo excludes already imported entries from future results.

From a [development checkout](#development) on the daemon host, you can also pass a full ID or unique prefix from `freehand sessions --all` to the helper in this checkout.

```sh
freehand sessions --all
npm run import -- SESSION_ID
```

Replace `SESSION_ID` with the ID. The helper reads the current shell's FreeHand home, resolves the saved working directory and supplies the plugin handle required by `paseo import`. Use the same account, `FREEHAND_HOME` and Paseo host as the provider. This helper targets Paseo 0.21's handle encoding. The in-app picker lets Paseo manage that encoding.

### What gets imported

- The provider reads the index under `$FREEHAND_HOME/sessions` (default `~/.freehand/sessions`). It skips drafts, invalid records, symlinked session directories and missing workspaces. It uses native IDs for deduplication. A missing or busy session fails to load instead of becoming a new conversation.
- FreeHand’s native history supplies user messages, replies, reasoning and tool calls. The plugin restores the initial task for headless `freehand -p` sessions from `task.md`, which FreeHand 0.1.5 omits from replay. It skips task files over 1 MiB. The adapter does not recreate old image attachments in the timeline. FreeHand retains the originals.
- The provider reports the saved model, effort, context window and available usage totals. FreeHand stores MCP server names and runtime state when Paseo connects tools. Keep the native session directory intact for future resumes.
- Import is a snapshot plus a link to the session. Edits made later in another FreeHand client do not stream into Paseo. Finish active turns in both clients before reloading the agent. Reload can stop a running turn.
- On reload, Paseo checks the recorded prompts before appending new turns. The plugin derives stable message IDs from the native session and prompt order. For chats from version 0.3.0 or earlier, it reads the active segment of the local Paseo timeline through the SDK and matches old identifiers by text. It keeps only IDs and hashes in memory during replay. No separate transcript or migration command is needed. If the histories really differ, Paseo keeps its existing timeline and warns you.

## Change the model or thinking effort

In a new, imported or resumed FreeHand chat, wait for the current turn to finish or stop it. Choose the model and effort in the composer before sending the next message. The next turn uses the new settings and retains the same FreeHand session ID and history.

FreeHand reports the effort levels available for each model and adjusts the current effort when a model changes. Models with no configurable levels have no thinking picker. **FreeHand default** uses the connection's configured defaults. On OpenAI Responses connections, the composer also exposes a **Fast** toggle (`fast_mode`) that sets FreeHand's session `service_tier` to `"priority"` (or resets it to the connection default when cleared). Changes persist in the individual session's `config.json`. Other chats and global defaults stay unchanged.

The plugin uses [Paseo’s direct provider API](https://paseo.sh/docs/plugins/providers) and starts an isolated Python process for each session. It calls FreeHand’s native `Controller` under the session lock and suppresses the global preference write for model and effort changes. No installed FreeHand files change. This uses internal APIs from FreeHand 0.1.5. Re-run the tests after FreeHand upgrades. A gateway model that needs a different wire format requires a new FreeHand session to avoid rewriting the transcript.

## Ask the user without pausing work

With Paseo agent tools enabled, FreeHand can send a native question card while it continues independent work. You can choose an option, select several when offered, type a custom answer or dismiss the card. A single card holds up to four questions.

![Paseo question card with two tabs, PDF and Markdown choices and a custom answer field](assets/ask-user.png)

For example, ask FreeHand to prepare a report, ask you which format to export, and keep checking the figures while you decide. FreeHand decides when to ask. A short instruction in the FreeHand process explains how to call the tool from Bash. A model can also invoke it directly with a command like this inside a Paseo session.

```sh
freehand mcp call paseo ask_user_question - <<'JSON'
{"questions":[
  {"title":"Which format should I export?","options":["PDF","Markdown"]},
  {"title":"Any extra notes?"}
]}
JSON
```

For multiple selections, add `"multiSelect": true` to a question. Each question accepts up to eight choices. Only one card can be pending at a time.

- During a turn the answer goes to FreeHand’s message queue. An in-progress command can finish before the model sees it.
- When the turn has finished, answering starts a follow-up in the same chat. Dismissing the card sends no answer. Stop, failure or a runtime reload can discard a pending card.
- Answers enter the chat history and go to the configured model. Avoid sensitive information. These questions do not provide a command approval gate.
- The tool is scoped to foreground FreeHand chats. Check for `ask_user_question` with `freehand mcp tools paseo` inside the session. If Paseo MCP tools are disabled, the model can still ask in ordinary chat.

## Switch providers

Select another provider in the same Paseo composer, choose its model, and send a message. To return, select FreeHand and send the next message. Paseo keeps one agent ID, records the switches on the timeline and opens a new native session at each switch. The destination receives a bounded summary of recent conversation history, which may include tool output. Only switch to a provider you trust with that context. Returning to FreeHand starts a new native session with this handoff. The earlier FreeHand session remains on disk.

FreeHand’s controller handles streaming, tool events, images and cancellation. The plugin uses FreeHand’s session MCP broker for stdio and HTTP servers. The broker lives in the `acp_mcp` module and handles MCP connections for the CLI. The agent runs without the ACP server or protocol. It handles credentials and sends prompts and results to the model service you configured.

## Configuration and troubleshooting

- If the daemon cannot find FreeHand, set `agents.providers.freehand.command` in the daemon's `config.json` to an array such as `["/absolute/path/to/freehand"]`. A trailing `acp` in an older configuration is ignored. The plugin reads the Python path from the executable’s shebang. For other launchers, set `agents.providers.freehand.env.PASEO_FREEHAND_PYTHON` to the absolute path of the environment’s Python executable. Check that it can run `python -I -c "import freehand"` using that path.
- To change the session location, set `agents.providers.freehand.env.FREEHAND_HOME` to an absolute path. The same session directory must remain available to the launched process.
- The model picker uses FreeHand's connection model list and can contact its model service. If discovery fails or the launch overrides `--api-base` or `--api-key-env`, the default remains available. Set `agents.providers.freehand.env.PASEO_FREEHAND_MODELS` to comma-separated IDs to replace discovery, or an empty string for the default alone.
- After changing daemon configuration, run `paseo reload`. Check `paseo provider models freehand --thinking` and `paseo plugin logs freehand-for-paseo`.

## Development

### Compatibility checks

[GitHub Actions](https://github.com/Rico0319/FreeHand-for-Paseo/actions/workflows/compatibility.yml) checks upstream versions daily at 10:17 UTC. The matrix pairs the minimum Paseo version from `paseo-plugin.json` and the latest stable CLI with both the current FreeHand PyPI release and Microsoft's exact `main` commit. The plugin SDK and client match each Paseo CLI. Pi and Codex are pinned for the handoff tests.

Scheduled checks skip previously passing combinations when the plugin revision and upstream versions are unchanged and no compatibility issue is open. A missing cache marker causes a fresh run. Pull requests and relevant pushes to `main` run the matrix. Choose **Run workflow** to force a retest, or clear the checkbox to use the daily check's skip logic.

Failures on `main` open or update a single issue mentioning the repository owner. The next passing matrix closes it. Test jobs have read-only repository permissions. Only the separate reporting job can write issues. No model keys are required. The workflow does not upgrade an existing installation or publish a registry update.

### Local development

Use Node.js 22.18 or later for the tests and import helper. From a clone, install the development dependencies and run the checks.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run test:compat
```

For a local installation, run `paseo plugin install "$PWD"` instead of the Git installation command above. Keep the checkout at the same path. After edits, run `npm run typecheck && paseo plugin reload freehand-for-paseo`.

### Tests

`npm run test:compat` runs all four suites below, including the isolated daemon tests. Use Node.js 22.19 or newer for the Pi version used in CI.

`npm test` runs the index and provider tests with a temporary home, the real FreeHand executable and a loopback model fixture. Set `FREEHAND_BIN` to override the executable. Installer tests use Python 3 with the standard `venv` module and stubbed release responses.

`npm run test:ask` uses a temporary Paseo daemon and a local model fixture to check asynchronous questions, mid-turn answers, follow-ups and dismissal. It requires `paseo` and `freehand` on PATH.

`npm run test:history` checks repeated messages, a follow-up from the FreeHand CLI and a conflicting history in an isolated daemon. It checks the actual history sync result and the visible timeline.

`npm run test:switch` requires the `paseo`, `freehand`, `pi` and `codex` CLIs on PATH. It starts a disposable local daemon, imports a CLI session and verifies FreeHand → Pi → FreeHand → Codex → FreeHand. It checks actual requests to the local model endpoints, the timeline after reload and the import picker. All tests run without paid model calls.

## License and attribution

The plugin code is available under the [MIT License](LICENSE). The [FreeHand artwork](THIRD_PARTY_NOTICES.md) comes from Microsoft’s FreeHand project.
