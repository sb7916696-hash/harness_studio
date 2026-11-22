"""A deterministic stand-in backend for protocol tests (no model, no downloads). `--model` picks the behaviour."""
from __future__ import annotations

import time

from vci_brain.inference.backends.base import Backend, BackendError


class FakeBackend(Backend):
    name = "fake"
    license = "none"

    def __init__(self, model: str = "ok", threads: int = 1) -> None:
        super().__init__()
        self.mode, self.model_id, self.parameters = model or "ok", f"fake:{model or 'ok'}", 0
        if self.mode == "noroute":
            self.tasks = ("error",)
        self.mark_loaded()

    def decide(self, task: str, payload: dict) -> dict:
        if task not in self.tasks:
            raise BackendError("unsupported_task", f"this backend does not do the {task} task")
        if self.mode == "boom":
            raise RuntimeError("model exploded")
        if self.mode == "slow":
            time.sleep(0.2)
        if self.mode == "invalid":
            return {"kind": task, "intent": "not_an_intent"}
        if task == "route":
            named = next((i for i, c in enumerate(payload["candidates"]) if c["app"].lower() in payload["request"].lower()), None)
            reply = {"kind": "route", "intent": "bug_fix", "level": "easy", "time": "short"}
            if self.mode == "badnamed":
                reply["named"] = 7
            elif named is not None:
                reply["named"] = named
            return reply
        if task == "error":
            return {"kind": "error", "class": "rate_limited"}
        return {"kind": "brief", "template": "task", "files": [], "constraints": [], "verify": []}
