// Paseo bundles the server entry. Embed the Python entry point so the same
// code works from directory and Git installs, independently of workspace cwd.
// Only the isolated FreeHand child uses these extensions. No site-packages
// edits, extra daemon, or PYTHONPATH entry are needed.
export const common = String.raw`
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from freehand import connections, session, ui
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


class SettingsError(Exception):
    pass


class Controls:
    def attach(self):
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

    def answer(self, text):
        with self.ctl.lock:
            if self.ctl.stopping:
                raise SettingsError("FreeHand is stopping.")
            if self.ctl.busy and self.ctl.agent.meta.get("status") == "running":
                self.ctl.agent.queue_message(text)
                return {"queued": True}
        return {"queued": False}

    def change(self, key, value):
        cfg = self.ctl.agent.cfg
        if value == "default":
            value = self.defaults.get(key)
            if key == "reasoning_effort":
                value = session.fit_effort(value, session.model_efforts(cfg))
        if not value:
            raise SettingsError("This connection has no default for that setting.")
        if key == "model":
            if len(value) > 512 or any(c.isspace() for c in value):
                raise SettingsError("Invalid model ID.")
            if cfg.get("gateway"):
                route = session.gateway_route(value, cfg["gateway"])
                if route["provider"] != self.ctl.agent.provider.name:
                    raise SettingsError("Start a new chat to switch API formats.")
        elif value not in session.model_efforts(cfg):
            raise SettingsError("This model does not support that effort level.")
        if cfg.get(key) == value:
            return
        # configure() validates and persists the session, then normally saves
        # the same setting as a global default. Suppress only that last step.
        with patch.object(session, "save_session_setting", lambda *_: None):
            self.ctl.configure(key, value)
        if key == "model" and value not in self.models:
            self.models.append(value)

    def change_service_tier(self, tier):
        cfg = self.ctl.agent.cfg
        if cfg.get("provider") != "openai-responses":
            raise SettingsError("Fast mode is only supported for OpenAI Responses connections.")
        if cfg.get("service_tier") == tier:
            return
        path = self.ctl.dir / "config.json"
        saved = json.loads(path.read_text(encoding="utf-8"))
        saved["service_tier"] = tier
        session._atomic_write_json(path, saved)
        cfg["service_tier"] = tier


inventory = json.loads(os.environ.pop("PASEO_FH_CATALOG", "") or "{}")
initial = {}
for key, field in [("PASEO_FH_MODEL", "model"), ("PASEO_FH_EFFORT", "reasoning_effort")]:
    value = os.environ.pop(key, "")
    if value:
        initial[field] = value
raw_fast = os.environ.pop("PASEO_FH_FAST", "")
initial_fast = True if raw_fast == "1" else False if raw_fast == "0" else None
`;

// Use the same user-facing flags for native discovery and direct sessions.
// Parsing them here keeps both paths independent of the ACP entry point.
export const nativeFlags = String.raw`
import argparse

parser = argparse.ArgumentParser(allow_abbrev=False)
for option in ["model", "effort", "provider", "api-base", "api-key-env"]:
    parser.add_argument("--" + option, dest="reasoning_effort" if option == "effort" else option.replace("-", "_"))
overrides = {k: v for k, v in vars(parser.parse_args()).items() if v}
`;

export const discovery = common + nativeFlags + "\nsys.exit(discover(overrides))";
