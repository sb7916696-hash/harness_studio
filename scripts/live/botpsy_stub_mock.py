"""
MOCK (not live): a stub llama.cpp HTTP server that returns deliberately broken replies, driven through the REAL LlamaServerBackend + worker.decide().
Class: mock integration. The model is NOT involved; this only exercises the worker's real handling of invalid replies.
  python scripts/live/botpsy_stub_mock.py
"""
from __future__ import annotations
import json, os, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
from vci_brain.inference import worker
from vci_brain.inference.backends.llama_server import LlamaServerBackend

MODE = {"v": "ok"}
def content(text, lp=0.0):
    toks = [{"token": ch, "logprob": lp} for ch in text]
    return {"choices": [{"message": {"content": text}, "logprobs": {"content": toks}}]}
REPLIES = {
    "not_json": lambda: content("Sure! I would route this to claude-code."),
    "missing_fields": lambda: content(json.dumps({"kind": "route", "intent": "bug_fix"}, separators=(",", ":"))),
    "wrong_kind": lambda: content(json.dumps({"kind": "error", "class": "auth"}, separators=(",", ":"))),
    "bad_label": lambda: content(json.dumps({"kind": "route", "intent": "make_coffee", "level": "easy", "time": "short"}, separators=(",", ":"))),
    "json_array": lambda: content("[1,2,3]"),
    "no_choices": lambda: {"choices": []},
    "valid_low_conf": lambda: content(json.dumps({"kind": "route", "intent": "bug_fix", "level": "easy", "time": "short"}, separators=(",", ":")), lp=-1.5),
    "valid_high_conf": lambda: content(json.dumps({"kind": "route", "intent": "bug_fix", "level": "easy", "time": "short"}, separators=(",", ":")), lp=-0.01),
    "http_500": None,
}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._send(200, {"status": "ok"} if self.path.startswith("/health") else {"model_alias": "stub", "model_ftype": "MOCK", "build_info": "stub", "default_generation_settings": {"n_ctx": 1}})
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        f = REPLIES[MODE["v"]]
        self._send(500, {"error": "boom"}) if f is None else self._send(200, f())

srv = HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
b = LlamaServerBackend(f"http://127.0.0.1:{srv.server_port}")
CANDS = [{"app": "claude-code", "state": "connected", "via": "cli_acp", "tier": "strong"}]
for mode in REPLIES:
    MODE["v"] = mode
    r = worker.decide(b, {"id": mode, "op": "decide", "task": "route", "request": "Fix the failing login test in src/auth.ts", "candidates": CANDS})
    print(json.dumps({"class": "MOCK", "stub_reply": mode, "ok": r["ok"], "error": r.get("error"), "decision": (r.get("decision") or {}).get("decision")}), flush=True)
# missing required request fields reach the worker's own check
for name, req in {"no_request": {"id": "x", "op": "decide", "task": "route"}, "empty_request": {"id": "x", "op": "decide", "task": "route", "request": "  "},
                  "bad_candidates": {"id": "x", "op": "decide", "task": "route", "request": "hi", "candidates": [{"app": 5}]}, "bad_task": {"id": "x", "op": "decide", "task": "nope", "request": "hi"}}.items():
    r = worker.decide(b, req); print(json.dumps({"class": "unit-through-live-code", "case": name, "ok": r["ok"], "error": r.get("error")}), flush=True)
