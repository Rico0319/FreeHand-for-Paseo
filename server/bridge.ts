// Paseo bundles the server entry. Embed the Python entry point so the same
// code works from directory and Git installs, independently of workspace cwd.
// Only the isolated FreeHand child uses these extensions. No site-packages
// edits, extra daemon, socket, or PYTHONPATH entry are needed.
export const bridge = String.raw`
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from freehand import acp, cli, connections, session, ui
from freehand.runtime.agent import SessionBusy


def explicit_models():
    raw = os.environ.get("PASEO_FREEHAND_MODELS")
    if raw is not None:
        return [item.strip() for item in raw.split(",") if item.strip()]


def discover(overrides):
    cfg = session.new_config(Path.cwd(), interactive=True, overrides=overrides)
    ids = explicit_models()
    if ids is None:
        ids = []
        if not {"api_base", "api_key_env"}.intersection(overrides):
            try:
                ids = ui.offered_models(cfg)
            except Exception:
                # Offline sessions and providers without a listing endpoint.
                pass
    # Reuse the same snapshot rather than re-reading models.json per model.
    cache = session.models_cache()
    with patch.object(session, "models_cache", lambda: cache):
        rows = catalog_rows(cfg, ids, cache.get("models") or {})
    print(json.dumps({"scope": ui.models_scope(cfg), "models": rows}))
    return 0


def catalog_rows(cfg, ids, cached):
    rows = []
    for name in dict.fromkeys(["default", *ids]):
        model = cfg.get("model") if name == "default" else name
        info = cached.get(model) or {}
        choices = session.model_efforts(cfg, model) if model else []
        rows.append({"id": name, "label": "FreeHand default" if name == "default"
                     else info.get("display_name") or name, "efforts": choices})
    return rows


def select(key, category, name, current, choices):
    return {"id": key, "category": category, "name": name, "type": "select",
            "currentValue": current, "options": [
                {"value": value, "name": value} for value in dict.fromkeys(choices)
            ]}


class PaseoServer(acp.Server):
    def open(self, params, *, load):
        # Apply the composer's initial values only at creation. Keep CLI
        # overrides separate so Reset restores the configured defaults.
        overrides = self.overrides if load else {**self.overrides, **initial}
        with patch.object(self, "overrides", overrides):
            response = super().open(params, load=load)
        sid = params["sessionId"] if load else response["sessionId"]
        self.ctl = self.sessions[sid].ctl
        self.questions = os.environ.pop("PASEO_FH_ASK", "") == "1" and "paseo" in (self.ctl.mcp_names or [])
        if self.questions:
            self.ctl.agent.prompt += (
                "\nFor decisions that need the user, ask asynchronously through bash with "
                f"{session.own_command()} mcp call paseo ask_user_question "
                "'{\"questions\":[{\"title\":\"Which format?\","
                "\"options\":[\"PDF\",\"Markdown\"]}]}' (1-4 questions, omit options for text, multiSelect for multiple choices). Use the user's language. "
                "Continue independent work without waiting or polling. An answer arrives as a user message. "
                "Never assume approval or ask for secrets.\n"
            )
        cfg = self.ctl.agent.cfg
        base = session.new_config(self.ctl.cwd, interactive=True, overrides=self.overrides)
        scope = ui.models_scope(cfg)
        # An imported session may belong to a different service or profile.
        self.defaults = base if ui.models_scope(base) == scope else cfg.copy()
        self.models = explicit_models()
        if self.models is None:
            self.models = inventory.get("ids") if inventory.get("scope") == scope else None
            self.models = self.models or connections.saved_models(cfg) or []
        self.models = list(dict.fromkeys([cfg["model"], *self.models]))
        return {**response, "configOptions": self.options()}

    def options(self):
        cfg = self.ctl.agent.cfg
        model = cfg["model"]
        options = [select("model", "model", "Model", model, self.models)]
        efforts = session.model_efforts(cfg)
        if efforts:
            options.append(select("reasoning_effort", "thought_level", "Thinking effort",
                                  cfg["reasoning_effort"], efforts))
        return options

    def dispatch(self, method, params, rid):
        if method == "_freehand/answer" and getattr(self, "questions", False):
            text = acp.string(params, "text")
            # Queue only while FreeHand can consume a message in this turn.
            # A late answer goes back through Paseo as an ordinary follow-up.
            with self.ctl.lock:
                if self.ctl.stopping:
                    raise acp.RpcError(-32000, "FreeHand is stopping.")
                if self.ctl.busy and self.ctl.agent.meta.get("status") == "running":
                    self.ctl.agent.queue_message(text)
                    return {"queued": True}
            return {"queued": False}
        if method != "session/set_config_option":
            return super().dispatch(method, params, rid)
        conv = self.sessions.get(acp.string(params, "sessionId"))
        if conv is None or conv.ctl is not self.ctl:
            raise acp.RpcError(-32602, "Unknown FreeHand session.")
        key = acp.string(params, "configId")
        value = acp.string(params, "value")
        if key not in ("model", "reasoning_effort"):
            raise acp.RpcError(-32602, "Unknown FreeHand setting.")
        with conv.lock:
            if conv.active or self.ctl.busy:
                raise acp.RpcError(-32000, "Finish or stop the current turn before changing settings.")
            try:
                with self.ctl.agent._session_lock():
                    self.change(key, value)
            except SessionBusy:
                raise acp.RpcError(-32000, "Another FreeHand process is using this session.")
        return {"configOptions": self.options()}

    def change(self, key, value):
        cfg = self.ctl.agent.cfg
        if value == "default":
            value = self.defaults.get(key)
            if key == "reasoning_effort":
                value = session.fit_effort(value, session.model_efforts(cfg))
        if not value:
            raise acp.RpcError(-32602, "This connection has no default for that setting.")
        if key == "model":
            if len(value) > 512 or any(c.isspace() for c in value):
                raise acp.RpcError(-32602, "Invalid model ID.")
            if cfg.get("gateway"):
                route = session.gateway_route(value, cfg["gateway"])
                if route["provider"] != self.ctl.agent.provider.name:
                    raise acp.RpcError(-32602, "Start a new chat to switch API formats.")
        elif value not in session.model_efforts(cfg):
            raise acp.RpcError(-32602, "This model does not support that effort level.")
        if cfg.get(key) == value:
            return
        # configure() validates and persists the session, then normally saves
        # the same setting as a global default. Suppress only that last step.
        with patch.object(session, "save_session_setting", lambda *_: None):
            self.ctl.configure(key, value)
        if key == "model" and value not in self.models:
            self.models.append(value)


if sys.argv[-1] == "--paseo-catalog":
    sys.argv.pop()
    acp.run = discover
else:
    acp.Server = PaseoServer
    inventory = json.loads(os.environ.pop("PASEO_FH_CATALOG", "") or "{}")
    initial = {}
    for key, field in [("PASEO_FH_MODEL", "model"), ("PASEO_FH_EFFORT", "reasoning_effort")]:
        value = os.environ.pop(key, "")
        if value:
            initial[field] = value
sys.exit(cli.main([*sys.argv[1:], "acp"]))
`;
