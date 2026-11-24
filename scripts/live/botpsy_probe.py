"""
Local-live probe of the llama-server decision backend through the worker's own decide() path (vci_brain.inference.worker.decide).
Needs a llama-server on --url (default http://127.0.0.1:8089). Prints one JSON line per case: model reply, confidence, error code, decision.
  python scripts/live/botpsy_probe.py [--url URL] [--cases fallback|sweep|file.json] [--min-conf X] [--timeout S]
Class: local live (real model, real backend and worker code, no Gateway). Mock stubs are in botpsy_stub_server.py and are labelled there.
"""
from __future__ import annotations
import argparse, json, os, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
from vci_brain.inference import worker
from vci_brain.inference.backends.llama_server import LlamaServerBackend

CANDS = [{"app": "claude-code", "state": "connected", "via": "cli_acp", "tier": "strong"},
         {"app": "codex", "state": "connected", "via": "cli_headless", "tier": "balanced"}]
FALLBACK_CASES = {
    "a_normal": "Fix the failing login test in src/auth.ts and run the tests",
    "e_unsupported_app": "Please use cursor to refactor the payments module",
    "f_ambiguous": "do the thing with the stuff",
}

def run(backend, name, request, cands=CANDS):
    t0 = time.perf_counter()
    backend.last_confidence = None
    resp = worker.decide(backend, {"id": name, "op": "decide", "task": "route", "request": request, "candidates": cands})
    return {"case": name, "request": request, "ms": round((time.perf_counter() - t0) * 1000), "confidence": None if backend.last_confidence is None else round(backend.last_confidence, 4),
            "ok": resp.get("ok"), "error": resp.get("error"), "reply": resp.get("reply"), "decision": (resp.get("decision") or {}).get("decision"),
            "intent": (resp.get("decision") or {}).get("intent"), "ranking": (resp.get("decision") or {}).get("ranking"), "guard": resp.get("guard"), "guarded_total": backend.guarded}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8089"); ap.add_argument("--cases", default="fallback")
    ap.add_argument("--min-conf", type=float, default=None); ap.add_argument("--timeout", type=float, default=None)
    a = ap.parse_args()
    b = LlamaServerBackend(a.url, min_confidence=a.min_conf, timeout_s=a.timeout)
    if a.cases == "fallback": cases = FALLBACK_CASES
    else: cases = {f"s{i:02d}": t for i, t in enumerate(json.load(open(a.cases, encoding="utf-8")))}
    for n, t in cases.items():
        print(json.dumps(run(b, n, t), ensure_ascii=False), flush=True)

if __name__ == "__main__":
    main()
