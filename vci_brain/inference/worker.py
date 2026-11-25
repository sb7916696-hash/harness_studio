"""
The decision worker: one local process, one JSON object per line on stdin and on stdout (docs/vci-brain/WORKER_PROTOCOL.md).

    python -m vci_brain.inference.worker --backend <vci|hf-llm|gliclass> --model <path or hub id> [--threads N]

The model behind `--backend` only RECOMMENDS task facts. This module validates every reply (integration/resolve.validate_reply) and builds the
`decision` with the deterministic policy (integration/resolve.resolve); a caller acts on `decision` only. stdout carries protocol lines and
nothing else (library prints are redirected to stderr); logs go to stderr. A bad line never ends the process.
"""
from __future__ import annotations

import argparse
import json
import sys
import time

from vci_brain.inference.backends import BACKENDS, BackendError, make_backend
from vci_brain.integration.resolve import resolve_guarded, validate_reply
from vci_brain.integration.schemas import validate_output

MAX_LINE_BYTES = 64 * 1024
MAX_CANDIDATES = 8
TASKS = ("route", "error", "brief")
CANDIDATE_REQUIRED = ("app", "state", "via", "tier")
# A caller that only knows application names (the OpenClaw vci-router plugin sends `{"app": ...}`) may leave the other fields out: they are
# filled with these neutral values, so the decision it gets back is only as informed as what it sent. A field that is present must still be valid.
CANDIDATE_DEFAULTS = {"state": "connected", "via": "cli_headless", "tier": "balanced"}
# A refusal intent that the request text does not back is overruled in the `decision` (integration/corroboration.py); `--no-corroboration` turns that off.
SETTINGS = {"corroborate_refusals": True}


def log(*parts) -> None:
    print("[worker]", *parts, file=sys.stderr, flush=True)


def _err(rid, code: str, message: str, **extra) -> dict:
    return {"id": rid, "ok": False, "error": {"code": code, "message": message}, **extra}


def check_request(req: dict) -> tuple[str, dict]:
    """(task, payload) for a decide request, or raises ValueError with a message naming the bad field."""
    task = req.get("task")
    if task not in TASKS:
        raise ValueError(f"task must be one of {', '.join(TASKS)}")
    if task in ("route", "brief"):
        if not isinstance(req.get("request"), str) or not req["request"].strip():
            raise ValueError("request must be a non-empty string")
    if task == "route":
        cands = req.get("candidates", [])  # omitted = no application offered
        if not isinstance(cands, list) or len(cands) > MAX_CANDIDATES:
            raise ValueError(f"candidates must be a list of at most {MAX_CANDIDATES} (pre-filter and cap it before calling)")
        cands = [{**CANDIDATE_DEFAULTS, **c} if isinstance(c, dict) and isinstance(c.get("app"), str) else c for c in cands]
        for i, c in enumerate(cands):
            if not isinstance(c, dict) or any(not isinstance(c.get(k), str) or not c[k] for k in CANDIDATE_REQUIRED):
                raise ValueError(f"candidates[{i}] must be an object with string fields {', '.join(CANDIDATE_REQUIRED)}")
        state = req.get("state", {})
        if not isinstance(state, dict) or not isinstance(state.get("limits", {}), dict):
            raise ValueError("state must be an object and state.limits an object")
        state = {**state, "limits": state.get("limits", {})}
        return task, {"request": req["request"], "candidates": cands, "state": state}
    if task == "error":
        if not isinstance(req.get("error"), dict):
            raise ValueError("error must be an object")
        return task, {"error": req["error"]}
    return task, {"request": req["request"]}


def decide(backend, req: dict) -> dict:
    rid = req.get("id")
    try:
        task, payload = check_request(req)
    except ValueError as e:
        return _err(rid, "bad_request", str(e))
    if task not in backend.tasks:
        return _err(rid, "unsupported_task", f"this backend does not do the {task} task")
    t0 = time.perf_counter()
    try:
        reply = backend.decide(task, payload)
    except BackendError as e:
        return _err(rid, e.code, e.message)
    except Exception as e:  # noqa: BLE001: a model failure is a reported failure, never a dead worker
        log("backend failure:", repr(e))
        return _err(rid, "model_error", f"{type(e).__name__}: {e}")
    latency = int((time.perf_counter() - t0) * 1000)
    cands = payload.get("candidates")
    problems = validate_reply(task, reply, cands) if isinstance(reply, dict) else ["reply is not an object"]
    if problems:
        return _err(rid, "invalid_reply", "; ".join(problems[:5]), reply=reply, latency_ms=latency)
    state = payload.get("state", {})
    inp = {"candidates": cands, "error": payload.get("error"),
           "state": {"limits": state.get("limits", {}), "previous": state.get("previous"), "duplicate": state.get("duplicate", False)}}
    try:
        decision, guard = resolve_guarded(task, reply, inp, payload.get("request") if SETTINGS["corroborate_refusals"] else None)
        problems = validate_output(task, decision, cands)
    except Exception as e:  # noqa: BLE001
        return _err(rid, "model_error", f"policy failed on this reply: {e!r}", reply=reply, latency_ms=latency)
    if problems:
        return _err(rid, "invalid_reply", "decision failed validation: " + "; ".join(problems[:5]), reply=reply, latency_ms=latency)
    return {"id": rid, "ok": True, "backend": backend.name, "model": backend.model_id, "latency_ms": latency, "reply": reply, "decision": decision, **({"guard": guard} if guard else {})}


def handle(backend, req: object) -> tuple[dict, bool]:
    """(response, stop). One request object in, one response object out."""
    if not isinstance(req, dict):
        return _err(None, "bad_request", "a request must be a JSON object"), False
    rid, op = req.get("id"), req.get("op")
    if rid is not None and (isinstance(rid, bool) or not isinstance(rid, (str, int))):
        return _err(None, "bad_request", "id must be a string or integer"), False
    if op == "ping":
        return {"id": rid, "ok": True, "op": "pong"}, False
    if op == "info":
        return {"id": rid, "ok": True, **backend.info()}, False
    if op == "shutdown":
        return {"id": rid, "ok": True, "op": "shutdown"}, True
    if op == "decide":
        return decide(backend, req), False
    return _err(rid, "bad_request", f"unknown op {op!r}; use ping, info, decide or shutdown"), False


def serve(backend, stdin, stdout) -> None:
    """The request loop on binary streams. Runs until shutdown or end of input."""
    def emit(obj: dict) -> None:
        stdout.write((json.dumps(obj, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii"))
        stdout.flush()

    emit({"op": "ready", **backend.info()})
    while True:
        raw = stdin.readline(MAX_LINE_BYTES + 1)
        if not raw:
            return
        if len(raw) > MAX_LINE_BYTES and not raw.endswith(b"\n"):
            while True:  # drop the rest of the oversized line without keeping it
                rest = stdin.readline(MAX_LINE_BYTES)
                if not rest or rest.endswith(b"\n"):
                    break
            emit(_err(None, "bad_request", f"line longer than {MAX_LINE_BYTES} bytes"))
            continue
        if not raw.strip():
            continue
        try:
            req = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as e:
            emit(_err(None, "bad_request", f"not valid JSON: {str(e)[:80]}"))
            continue
        try:
            resp, stop = handle(backend, req)
        except Exception as e:  # noqa: BLE001: last line of defence
            log("unhandled:", repr(e))
            resp, stop = _err(req.get("id") if isinstance(req, dict) else None, "model_error", f"internal error: {type(e).__name__}"), False
        emit(resp)
        if stop:
            return


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--backend", required=True, choices=BACKENDS)
    ap.add_argument("--model", default=None, help="checkpoint folder, local model folder or hub id (backend specific)")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--unconstrained", action="store_true", help="vci backend: plain greedy decoding, so a model that does not know the reply format shows as invalid_reply")
    ap.add_argument("--no-corroboration", action="store_true", help="do not overrule refusal intents that the request text does not back (the raw policy decision)")
    args = ap.parse_args(argv)
    SETTINGS["corroborate_refusals"] = not args.no_corroboration
    real_out = sys.stdout.buffer
    sys.stdout = sys.stderr  # nothing a library prints can reach the protocol stream
    threads = max(1, min(args.threads, 8))
    try:
        backend = make_backend(args.backend, args.model, threads, **({"unconstrained": True} if args.unconstrained else {}))
    except Exception as e:  # noqa: BLE001
        log("could not load the backend:", repr(e))
        real_out.write((json.dumps({"op": "error", "error": {"code": e.code if isinstance(e, BackendError) else "model_error", "message": f"{type(e).__name__}: {e}"}}, ensure_ascii=True) + "\n").encode("ascii"))
        real_out.flush()
        return 2
    for note in backend.notes:
        log("note:", note)
    serve(backend, sys.stdin.buffer, real_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
