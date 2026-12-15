# FreeHand for Paseo

Start a FreeHand agent in Paseo or choose **Import session** to continue an existing conversation. Search for its title or FreeHand ID. Workspace imports show chats from the same working directory.

The plugin lists sessions in the daemon user's FreeHand home and asks FreeHand to reopen the selected ID over ACP. Paseo stores a timeline and the original session handle. Future prompts continue that conversation. Close any active turn in another FreeHand client before importing.

## Setup

Use a Linux or macOS daemon with Paseo 0.21.3 or later, a Python environment containing a configured FreeHand CLI with ACP support. Tested on Linux with FreeHand 0.1.5. Run `freehand login` on the host if required. The provider command defaults to `freehand acp`. Only enable one provider named `freehand`.

## Data and permissions

The plugin reads session metadata, message records and initial headless tasks in `FREEHAND_HOME` (default `~/.freehand`). FreeHand supplies history, reasoning, tool output and live responses. The model picker uses FreeHand’s model discovery, which may contact your configured service. Set `PASEO_FREEHAND_MODELS` to a comma-separated list or an empty string to skip discovery.

FreeHand runs commands and edits files with the daemon user's access, without Paseo approval prompts. Use trusted workspaces and MCP servers. FreeHand handles credentials and sends requests to its configured model service.

You can change the model and reasoning effort between prompts. The plugin extends FreeHand’s Python ACP server in memory and uses its controller to save choices for this chat only. The bridge depends on FreeHand internals. Switching API formats inside a FreeHand session is unavailable.

When you switch Paseo providers, Paseo opens a new native session and sends recent history to the destination. The full timeline remains in Paseo. The adapter does not reconstruct historical image attachments in Paseo.
