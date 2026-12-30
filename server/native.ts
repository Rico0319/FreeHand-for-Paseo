import { common, nativeFlags } from "./bridge.ts";

// One Controller per isolated interpreter. FreeHand's web UI uses the same
// listener API. acp_mcp is FreeHand's private per-session MCP credential
// broker, also used by "freehand mcp". It does not speak ACP to the agent.
export const native =
  common +
  nativeFlags +
  String.raw`
import base64
import signal
import threading
import uuid

from freehand import acp_mcp, control, mcp
from freehand.runtime.agent import image_part

wire, sys.stdout = sys.stdout, sys.stderr
output_lock = threading.Lock()


def write(**message):
    with output_lock:
        print(json.dumps(message, ensure_ascii=False), file=wire, flush=True)


def servers(config, cwd):
    entries = []
    for name, spec in config.items():
        field = "headers" if spec["type"] == "http" else "env"
        entries.append({"name": name, **spec, field: [
            {"name": k, "value": v} for k, v in spec.get(field, {}).items()
        ]})
    return acp_mcp.validate(entries, cwd)


class Native(Controls):
    ctl = broker = turn = tool = chunk = None
    overrides = overrides

    def __init__(self):
        self.lock = threading.RLock()

    def open(self, request):
        cwd = Path.cwd().resolve()
        specs = servers(request["servers"], cwd)
        sid = request.get("sid")
        if sid:
            directory = session.sessions_dir() / sid
            cfg = directory / "config.json"
            if directory.is_symlink() or not cfg.is_file() or cfg.is_symlink():
                raise SettingsError("FreeHand session not found.")
            if Path(json.loads(cfg.read_text())["workdir"]).resolve() != cwd:
                raise SettingsError("FreeHand session belongs to another workspace.")
        else:
            session_overrides = {**overrides, **initial}
            if initial_fast is not None:
                effective = session.new_config(cwd, interactive=True, overrides=session_overrides)
                if effective.get("provider") == "openai-responses":
                    session_overrides["service_tier"] = "priority" if initial_fast else None
                elif initial_fast is True:
                    raise SettingsError("Fast mode is only supported for OpenAI Responses connections.")
            directory = session.create(cwd, interactive=True, overrides=session_overrides)
        self.broker = acp_mcp.Broker(directory, specs)
        self.ctl = control.Controller(directory, cwd)
        if self.ctl.locked_elsewhere():
            raise SettingsError("FreeHand session is busy.")
        known = acp_mcp.servers(session.load_settings(), directory)
        names = [name for name, spec in known.items() if not spec.get("_acp_removed")]
        self.ctl.mcp_names = names
        if sid and not self.ctl.fresh:
            self.ctl.mcp_refresh = ("<context>\nMCP connections have been refreshed for this session. "
                                    "The current server list replaces the earlier list.\n" +
                                    (mcp.note(names, session.own_command() + " mcp") if names else "No MCP servers.") +
                                    "\n</context>")
        self.attach()
        if sid:
            for event in control.history(directory):
                self.replay(event)
        self.ctl.listeners.append(self.on_event)
        return {"sid": directory.name, "config": self.config()}

    def config(self):
        cfg = self.ctl.agent.cfg
        efforts = session.model_efforts(cfg)
        fast = (
            {
                "controls": [
                    {
                        "type": "toggle",
                        "key": "fast_mode",
                        "label": "Fast",
                        "description": "Use OpenAI priority service tier for lower latency.",
                        "icon": "Zap",
                        "defaultValue": self.defaults.get("service_tier") == "priority",
                    }
                ],
                "providerOptions": {"fast_mode": cfg.get("service_tier") == "priority"},
            }
            if cfg.get("provider") == "openai-responses"
            else {"controls": [], "providerOptions": {}}
        )
        return {"model": cfg["model"], "models": [{"id": m, "label": m} for m in self.models],
                "modes": [], "thinkingOptions": [{"id": e, "label": e} for e in efforts],
                **({"thinkingOption": cfg["reasoning_effort"]} if efforts else {}), **fast}

    def configure(self, changes):
        if self.turn or self.ctl.busy:
            raise SettingsError("Finish or stop the current turn before changing settings.")
        if changes.get("mode") not in (None, "freehand") or changes.get("settings"):
            raise SettingsError("Unsupported FreeHand setting.")
        options = changes.get("providerOptions")
        if options is not None:
            if not isinstance(options, dict) or any(k != "fast_mode" for k in options):
                raise SettingsError("Unsupported FreeHand setting.")
            fast = options.get("fast_mode")
            if "fast_mode" in options and fast is not None and type(fast) is not bool:
                raise SettingsError("Fast mode must be true, false, or null.")
        with self.ctl.agent._session_lock():
            if options is not None and "fast_mode" in options and self.ctl.agent.cfg.get("provider") != "openai-responses":
                raise SettingsError("Fast mode is only supported for OpenAI Responses connections.")
            model = changes.get("model") or "default"
            if model == "default":
                model = self.defaults.get("model")
            effort = changes.get("thinkingOption") or "default"
            offered = session.model_efforts(self.ctl.agent.cfg, model if "model" in changes else None)
            if effort != "default" and effort not in offered:
                raise SettingsError("This model does not support that effort level.")
            if "model" in changes:
                self.change("model", model)
            if "thinkingOption" in changes and offered:
                self.change("reasoning_effort", effort)
            if options is not None and "fast_mode" in options:
                fast = options["fast_mode"]
                tier = "priority" if fast is True else None if fast is False else self.defaults.get("service_tier")
                self.change_service_tier(tier)
        return self.config()

    def item(self, kind, **fields):
        write(type="timeline.item", item={"id": uuid.uuid4().hex, "type": kind, **fields})

    def replay(self, event):
        kind = event["type"]
        if kind in ("user", "assistant", "thought"):
            self.item({"user": "user_message", "assistant": "assistant_message", "thought": "reasoning"}[kind],
                      text=event["text"])
        elif kind == "tool":
            self.start_tool(event)
            self.end_tool(event)

    def start_tool(self, event):
        self.chunk = None
        key = uuid.uuid4().hex
        args = event.get("args") or {}
        self.tool = {"id": key, "callId": key, "name": event["name"], "status": "running", "error": None,
                     "detail": {"type": "shell", "command": str(args.get("command") or event["name"]), "output": ""}}
        self.item("tool_call", **self.tool)

    def end_tool(self, event):
        if not self.tool:
            return
        ok = event.get("ok") and event.get("done", True)
        self.tool["detail"]["output"] = event.get("output", self.tool["detail"]["output"])
        self.tool.update(status="completed" if ok else "failed", error=None if ok else "Tool did not complete")
        self.item("tool_call", **self.tool)
        self.tool = None

    def on_event(self, event):
        with self.lock:
            if not self.turn:
                return
            kind = event["type"]
            if kind == "user" and not event.get("queued") and not self.accepted:
                self.accepted = True
                self.item("user_message", text=event["text"], clientMessageId=self.client)
                write(type="session.prompt_result", clientMessageId=self.client,
                      result={"type": "turn", "turnId": self.turn})
                write(type="session.turn", turnId=self.turn, state="started")
            elif kind in ("text", "reasoning"):
                shape = "assistant_message" if kind == "text" else "reasoning"
                if not self.chunk or self.chunk["type"] != shape:
                    self.chunk = {"type": shape, "text": "", "id": uuid.uuid4().hex}
                self.chunk["text"] += event["delta"]
                write(type="timeline.item", item=self.chunk)
            elif kind == "tool_start":
                self.start_tool(event)
            elif kind == "tool_output" and self.tool:
                detail = self.tool["detail"]
                detail["output"] = (detail["output"] + event["delta"])[:control.OUTPUT_MAX]
                self.item("tool_call", **self.tool)
            elif kind == "tool_end":
                self.end_tool(event)
            elif kind in ("retry", "transport_fallback"):
                self.chunk = None
                self.item("assistant_message", text="\n\n[Retrying the model request.]\n\n")
            elif kind == "turn_end":
                self.status = event["status"]
                if self.status not in ("replied", "interrupted", "error") and event.get("summary"):
                    self.item("assistant_message", text=event["summary"])
            elif kind == "idle":
                self.end_tool({})
                state = ("canceled" if self.status == "interrupted" else
                         "completed" if self.status in ("replied", "done", "stopped_refusal", "context_full",
                                                       "stopped_max_turns") else "failed")
                error = {"error": {"message": "The FreeHand turn failed."}} if state == "failed" else {}
                turn = self.turn
                self.turn = self.chunk = None
                write(type="session.turn", turnId=turn, state=state, **error)

    def prompt(self, request):
        if self.turn or self.ctl.busy:
            raise SettingsError("A FreeHand turn is already running.")
        images = []
        for image in request["images"]:
            data = base64.b64decode(image["data"], validate=True)
            part = image_part(data)
            if not part or not part["image_url"].startswith("data:" + image["mimeType"] + ";"):
                raise SettingsError("Invalid image.")
            images.append(("image", data))
        if len(images) > control.IMAGES_MAX:
            raise SettingsError("Too many images.")
        with self.lock:
            self.client = request["client"]
            self.turn = "freehand:" + self.client
            self.accepted = False
            self.status = "error"
            try:
                self.ctl.send(request["text"], images)
            except Exception:
                self.turn = None
                raise

    def stop(self):
        if self.ctl and self.ctl.busy:
            self.ctl.interrupt()
            self.broker.cancel()
            if self.ctl.worker:
                self.ctl.worker.join(10)
                if self.ctl.worker.is_alive():
                    raise SettingsError("FreeHand did not stop in time.")

    def close(self):
        try:
            self.stop()
        finally:
            if self.ctl:
                self.ctl.closed = True
                self.ctl.suggestions.cancel()
            if self.broker:
                self.broker.close()

    def handle(self, req):
        op = req["op"]
        if op == "open":
            return self.open(req)
        if op == "configure":
            return self.configure(req["changes"])
        if op == "prompt":
            return self.prompt(req)
        if op == "interrupt":
            return self.stop()
        if op == "answer" and self.questions:
            return self.answer(req["text"])
        raise SettingsError("Unknown FreeHand request.")


def terminate(*_):
    raise KeyboardInterrupt


runner = Native()
signal.signal(signal.SIGTERM, terminate)
try:
    for line in sys.stdin.buffer:
        req = json.loads(line)
        try:
            write(reply=req["id"], result=runner.handle(req))
        except SettingsError as exc:
            write(reply=req["id"], error=str(exc))
        except (SessionBusy, control.ControlError):
            write(reply=req["id"], error="FreeHand is busy or unavailable. Check the session and login.")
        except Exception:
            # Protocol errors must never expose credential headers or request bodies.
            write(reply=req["id"], error="FreeHand could not complete the request.")
except (KeyboardInterrupt, BrokenPipeError):
    pass
finally:
    runner.close()
`;
