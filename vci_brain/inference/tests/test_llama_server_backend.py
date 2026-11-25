"""Offline tests of the `llama-server` decision backend against a stub llama.cpp HTTP server (NOT a live model: see docs/engineering/LIVE_OPENCLAW_TEST_REPORT.md)."""
from __future__ import annotations

import json
import math
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from vci_brain.inference import worker
from vci_brain.inference.backends import make_backend
from vci_brain.inference.backends.base import BackendError
from vci_brain.inference.backends.llama_server import LlamaServerBackend, grammar


def _tokens(pieces_probs):
    return [{"token": t, "logprob": math.log(p), "top_logprobs": []} for t, p in pieces_probs]


class Stub:
    """A tiny llama-server: /health, /props and /v1/chat/completions that answers with `content` and per-token probabilities."""

    def __init__(self, content: str, probs, status: int = 200):
        self.requests: list[dict] = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):  # silence
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path == "/health":
                    self._send(200, {"status": "ok"})
                elif self.path == "/props":
                    self._send(200, {"model_alias": "stub-model", "model_ftype": "Q8_0", "build_info": "stub",
                                     "default_generation_settings": {"n_ctx": 4096}})
                else:
                    self._send(404, {})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append(body)
                if status != 200:
                    self._send(status, {"error": "x"})
                    return
                self._send(200, {"choices": [{"message": {"content": content}, "logprobs": {"content": _tokens(probs)}}]})

        self.server = HTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


ROUTE = '{"kind":"route","intent":"bug_fix","level":"easy","time":"short"}'
PIECES = ['{"', "kind", '":"', "route", '","', "intent", '":"', "bug", "_fix", '","', "level", '":"', "easy", '","', "time", '":"', "short", '"}']


def route_req(text="Fix the login bug in auth.ts"):
    return {"id": "1", "op": "decide", "task": "route", "request": text, "state": {"limits": {}}, "candidates": []}


def test_loopback_only():
    with pytest.raises(ValueError, match="loopback"):
        LlamaServerBackend("http://example.com:8080")
    with pytest.raises(ValueError, match="credentials"):
        LlamaServerBackend("http://user:pw@127.0.0.1:1")


def test_grammar_covers_the_closed_vocabulary():
    g = grammar("route", 2)
    assert '"\\"bug_fix\\""' in g and '[0-1]' in g and "unsafe_request" in g
    assert "rate_limited" in grammar("error")
    assert "run_tests" in grammar("brief")


def test_valid_reply_goes_through_the_worker_and_is_resolved_by_the_policy():
    stub = Stub(ROUTE, [(t, 0.99) for t in PIECES])
    try:
        b = make_backend("llama-server", stub.url)
        resp = worker.decide(b, route_req())
        assert resp["ok"] and resp["backend"] == "llama-server" and resp["model"] == "stub-model"
        assert resp["reply"]["intent"] == "bug_fix" and resp["decision"]["kind"] == "route"
        body = stub.requests[0]
        assert body["temperature"] == 0 and "grammar" in body and body["chat_template_kwargs"] == {"enable_thinking": False}
        assert body["messages"][-1]["role"] == "user" and "Fix the login bug" in body["messages"][-1]["content"]
    finally:
        stub.close()


def test_low_confidence_is_reported_so_the_caller_falls_back():
    probs = [(t, 0.99) for t in PIECES]
    probs[7] = ("bug", 0.2)  # the intent token: the model is unsure
    stub = Stub(ROUTE, probs)
    try:
        resp = worker.decide(make_backend("llama-server", stub.url), route_req())
        assert resp["ok"] is False and resp["error"]["code"] == "low_confidence"
    finally:
        stub.close()


def test_forced_tokens_and_soft_level_do_not_lower_the_confidence():
    probs = [(t, 0.99) for t in PIECES]
    probs[3] = ("route", 0.007)  # a grammar-forced token the model disliked
    probs[12] = ("easy", 0.3)  # level is a soft call
    stub = Stub(ROUTE, probs)
    try:
        assert worker.decide(make_backend("llama-server", stub.url), route_req())["ok"] is True
    finally:
        stub.close()


def test_non_json_text_is_invalid_reply():
    stub = Stub("I think this is a bug fix.", [("I", 0.9)])
    try:
        resp = worker.decide(make_backend("llama-server", stub.url), route_req())
        assert resp["ok"] is False and resp["error"]["code"] == "invalid_reply"
    finally:
        stub.close()


def test_out_of_vocabulary_label_is_rejected_by_the_worker_validation():
    stub = Stub('{"kind":"route","intent":"make_coffee","level":"easy","time":"short"}', [("x", 0.99)])
    try:
        resp = worker.decide(make_backend("llama-server", stub.url), route_req())
        assert resp["ok"] is False and resp["error"]["code"] == "invalid_reply"
    finally:
        stub.close()


def test_http_error_is_a_model_error_not_a_crash():
    stub = Stub(ROUTE, [], status=500)
    try:
        resp = worker.decide(make_backend("llama-server", stub.url), route_req())
        assert resp["ok"] is False and resp["error"]["code"] == "model_error"
    finally:
        stub.close()


def test_unreachable_server_fails_at_startup_not_with_a_guess():
    with pytest.raises(RuntimeError, match="did not answer"):
        LlamaServerBackend("http://127.0.0.1:9", wait_s=0.5)


def test_unreachable_at_start_is_coded_unreachable_and_fast(monkeypatch):
    import time
    from vci_brain.inference.backends.llama_server import ServerUnreachable
    monkeypatch.setenv("VCI_LLAMA_WAIT_S", "0.5")
    t0 = time.monotonic()
    with pytest.raises(ServerUnreachable) as ei:
        LlamaServerBackend("http://127.0.0.1:9")
    assert ei.value.code == "unreachable" and time.monotonic() - t0 < 5  # the env wait is honoured (the default is 3 s, no longer 20 s)


def test_server_that_goes_away_after_start_is_unreachable_not_model_error():
    stub = Stub(ROUTE, [])
    backend = make_backend("llama-server", stub.url)
    stub.close()
    resp = worker.decide(backend, route_req())
    assert resp["ok"] is False and resp["error"]["code"] == "unreachable"


def test_error_task():
    stub = Stub('{"kind":"error","class":"busy"}', [(t, 0.99) for t in ['{"', "kind", '":"', "error", '","', "class", '":"', "busy", '"}']])
    try:
        resp = worker.decide(make_backend("llama-server", stub.url), {"id": "2", "op": "decide", "task": "error", "error": {"text": "overloaded"}})
        assert resp["ok"] and resp["reply"] == {"kind": "error", "class": "busy"}
    finally:
        stub.close()


def test_a_named_application_that_is_not_in_the_request_text_is_dropped():
    reply = '{"kind":"route","intent":"bug_fix","level":"easy","time":"short","named":0}'
    pieces = PIECES[:-1] + ['","', "named", '":', "0", "}"]
    stub = Stub(reply, [(t, 0.99) for t in pieces])
    try:
        b = make_backend("llama-server", stub.url)
        req = {**route_req("hmm do the thing"), "candidates": [{"app": "opencode"}]}
        resp = worker.decide(b, req)
        assert resp["ok"] and "named" not in resp["reply"] and b.guarded == 1
        req = {**route_req("please use opencode for this"), "candidates": [{"app": "opencode"}]}
        assert worker.decide(b, req)["reply"]["named"] == 0
    finally:
        stub.close()
