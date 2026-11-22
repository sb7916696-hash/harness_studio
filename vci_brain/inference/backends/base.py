"""
The one small interface every decision backend implements.

    backend.decide(task, payload) -> reply dict

`payload` is the worker request: {"request": str, "candidates": [...], "state": {...}} for route, {"error": {...}} for error,
{"request": str} for brief. The reply is what the MODEL recommends (route_reply / error_reply / brief shape); the worker validates it
and the deterministic policy (integration/resolve.py) turns it into the decision. A backend never decides anything itself.
"""
from __future__ import annotations

import time


class BackendError(Exception):
    """A backend failure the worker reports as ok:false with `code` (unsupported_task, model_error, invalid_reply, timeout)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code, self.message = code, message


class Backend:
    name = "base"
    model_id = ""
    parameters: int | None = None
    license = "unknown"
    device = "cpu"
    tasks: tuple[str, ...] = ("route", "error", "brief")
    loaded_ms = 0
    notes: list[str]

    def __init__(self) -> None:
        self.notes = []
        self._t0 = time.perf_counter()

    def mark_loaded(self) -> None:
        self.loaded_ms = int((time.perf_counter() - self._t0) * 1000)

    def decide(self, task: str, payload: dict) -> dict:  # pragma: no cover - interface
        raise NotImplementedError

    def info(self) -> dict:
        out = {"backend": self.name, "model": self.model_id, "parameters": self.parameters, "license": self.license, "device": self.device,
               "ready": True, "tasks": list(self.tasks), "loaded_ms": self.loaded_ms}
        if self.notes:
            out["notes"] = list(self.notes)
        return out


def scenario_of(task: str, payload: dict) -> dict:
    """The payload as a scenario record, the shape scenario/render.py reads (used by the vci backend)."""
    inp: dict = {}
    if task in ("route", "brief"):
        inp["request"] = payload["request"]
    if task == "route":
        inp["candidates"] = payload["candidates"]
        inp["state"] = payload["state"]
    if task == "error":
        inp["error"] = payload["error"]
    return {"task": task, "input": inp}
