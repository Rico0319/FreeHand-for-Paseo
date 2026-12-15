# FreeHand for Paseo

Start a new FreeHand chat or choose **Import session** to continue a conversation from the FreeHand terminal or web app. Search by title or native session ID. You can change models and reasoning effort between prompts, including in imported chats.

## How it works

The plugin runs on the daemon host. It connects Paseo’s provider API directly to FreeHand’s Python controller. FreeHand saves those choices for the current session. Your defaults and other conversations stay unchanged.

Paseo replays messages, reasoning and tool output on import. The next prompt continues the original FreeHand session. Switching to another provider starts a new native session and sends that provider recent conversation history, which can include tool output. Paseo keeps the combined timeline. Reloading an idle agent can bring in new turns from the FreeHand CLI. If the recorded prompts differ, Paseo keeps its existing history.

## Questions during a task

In foreground chats with Paseo tools enabled, FreeHand can ask up to four questions on a native Paseo card and continue other work. Answer during the turn or respond later to start a follow-up. Dismissing a question sends no answer. Pending cards are held in memory and can disappear on reload.

The plugin adds a short tool hint to FreeHand’s prompt. It uses Paseo’s MCP tool transport, so Bash remains FreeHand’s only native tool. Answers enter the conversation and go to the model service. Avoid entering secrets. Questions do not control command execution.

## Setup

Use Paseo 0.21.3 or later on a Linux or macOS daemon host. The plugin was tested on Linux with FreeHand 0.1.5. Install the FreeHand Python CLI separately, sign in with `freehand login` or configure a model service, and make sure the daemon can find `freehand`. If your launcher has no Python path in its first line, set `PASEO_FREEHAND_PYTHON` to the absolute path of the Python executable in FreeHand’s environment.

Only one enabled plugin can register the `freehand` provider. The model picker may contact your model service. Set `PASEO_FREEHAND_MODELS` to a comma-separated list of model IDs or an empty string to skip discovery.

## CLI updates

**Settings → Providers → FreeHand** checks PyPI for stable releases or GitHub for commits on Microsoft’s main branch, depending on how you installed FreeHand. Checks send no prompts or session files. Only selecting **Update** downloads and installs the FreeHand CLI and its dependencies on the daemon host. The plugin runs `freehand update` for uv tool, pipx and supported Git installs, or upgrades `freehand-ai` with the environment’s pip for a pip install from PyPI. Installer output appears in Paseo. Use your original installer for pinned Git revisions or source checkouts.

## Permissions and limits

**FreeHand runs commands, edits files and calls tools with the daemon account’s access without asking Paseo for approval.** Use trusted projects and MCP servers. FreeHand manages credentials and sends prompts, relevant files and tool results to the configured model service.

The plugin reads session metadata, messages, initial headless tasks and usage records under `FREEHAND_HOME` (default `~/.freehand`). Paseo stores the imported timeline and a reference to the session. The plugin reads local Paseo history to recover message IDs for older chats. Keep the native session on disk and finish any active turn before importing. Historical image attachments remain in FreeHand.

The controls depend on FreeHand’s Python internals. A FreeHand upgrade can affect compatibility. Start a new chat if the model requires a different API format.
