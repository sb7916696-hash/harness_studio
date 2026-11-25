"""
Collects the raw evidence for ONE brain-model candidate. Class: local live (real llama-server, real LlamaServerBackend + worker.decide code path that the
vci-router plugin uses). No scoring happens here; scripts/live/model_eval_report.py scores the rows (so the confidence floor can be applied offline and
chosen on the dev split only).

  python scripts/live/model_eval.py --model qwen3.5-4b [--trials 3] [--port 8090] [--tool-trials 3]

`--model` is an entry of openclaw-config/brain-models.json (same flags as the production launcher start-llama-server.ps1: ctx 16384, 6 threads, -ngl 0,
--jinja, --reasoning off, model-card sampler defaults). Measures per model:
  perf     load time (server log), cold TTFT of the real decision prompt (cache_prompt false), prefill tok/s, decode tok/s, peak RSS of the server
  decisions  every item of scripts/live/eval_set.json through worker.decide with the production candidate shape ({"app": name} only, as the plugin sends),
             greedy, confidence floor DISABLED (min_confidence 0) so the raw reply + confidence of every item is kept; the floor is applied offline.
             dev split: 1 trial; heldout split: --trials trials, item order shuffled per trial (different prompt-cache state each time).
  toolcall   the real nested decision_evaluate schema (OpenClaw src/agents/tools/decision-tool-schema.ts) offered as an OpenAI tool; the model must author
             the nested `questions`/`state` arguments; checked by jsonschema and by semantic checks (see check_call). Sampled at 0.3, seed varied per trial.
Writes docs/engineering/live/data/model_eval_<model>.json. Starts and stops its own server; never touches 8089/18890.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_eval_items import fingerprint, load_items  # noqa: E402
import jsonschema  # noqa: E402
import psutil  # noqa: E402

from vci_brain.inference import worker  # noqa: E402
from vci_brain.inference.backends.llama_server import LlamaServerBackend  # noqa: E402
from vci_brain.inference.backends.prompts import user_turn  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
REGISTRY = json.load(open(os.path.join(ROOT, "openclaw-config", "brain-models.json"), encoding="utf-8"))
DEFAULT_APPS = ["claude-code", "codex"]
LEVELS = ["easy", "medium", "hard", "none"]

# Mirror of DecisionEvaluateInput (openclaw-main/src/agents/tools/decision-tool-schema.ts), choice branch only plus the shared envelope.
_entry = {"anyOf": [{"type": "string"}, {"type": "object", "additionalProperties": True}, {"type": "array", "items": {}}, {"type": "null"}]}
DECISION_INPUT_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["state", "questions"],
    "properties": {
        "contractVersion": {"type": "integer", "const": 2, "description": "Use 2 for tagged state and native question types; omit for legacy text/JSON state."},
        "state": {**_entry, "description": "With contractVersion 2: {type: 'text', text}, {type: 'json', value}, {type: 'image', dataUri, text?}, or {type: 'list', items: [{id, content}]}."},
        "questions": {"type": "object", "minProperties": 1, "additionalProperties": {"anyOf": [
            {"type": "object", "additionalProperties": False, "required": ["type", "criteria"],
             "properties": {"type": {"const": "choice"}, "instructions": _entry, "criteria": {"type": "object", "minProperties": 2, "additionalProperties": _entry}}},
            {"type": "object", "additionalProperties": False, "required": ["type"],
             "properties": {"type": {"const": "boolean"}, "instructions": _entry, "criteria": {"anyOf": [{"type": "null"}, {"type": "object", "properties": {"true": _entry, "false": _entry}, "additionalProperties": False}]}}},
        ]}},
    },
}
DECISION_TOOL = {"type": "function", "function": {
    "name": "decision_evaluate",
    "description": "Ask the configured decision model typed questions about some state and get typed answers (labels) back.",
    "parameters": DECISION_INPUT_SCHEMA}}


def post(url: str, body: dict, timeout: float = 300.0) -> dict:
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 loopback only
        return json.loads(r.read())


def get(url: str, timeout: float = 5.0) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as r:  # noqa: S310 loopback only
        return json.loads(r.read())


def check_call(resp: dict, request_text: str) -> tuple[bool, str]:
    """(valid, reason). Valid = a genuine tool call, JSON arguments that satisfy the real schema AND carry what was asked."""
    try:
        msg = resp["choices"][0]["message"]
    except (KeyError, IndexError):
        return False, "no message"
    calls = msg.get("tool_calls") or []
    if not calls:
        return False, "no tool call (text: %r)" % (msg.get("content") or "")[:80]
    fn = calls[0].get("function") or {}
    if fn.get("name") != "decision_evaluate":
        return False, "wrong tool %r" % fn.get("name")
    try:
        args = json.loads(fn.get("arguments") or "")
    except ValueError:
        return False, "arguments not JSON"
    try:
        jsonschema.validate(args, DECISION_INPUT_SCHEMA)
    except jsonschema.ValidationError as e:
        return False, "schema: " + e.message[:90]
    state = args["state"]
    text = state if isinstance(state, str) else (state.get("text") if isinstance(state, dict) else None)
    if not isinstance(text, str) or request_text.strip() not in text:
        return False, "state does not carry the request"
    qs = args["questions"]
    if list(qs.keys()) != ["level"]:
        return False, "question ids %r (wanted ['level'])" % list(qs.keys())
    q = qs["level"]
    if q.get("type") != "choice" or not isinstance(q.get("criteria"), dict):
        return False, "level is not a choice question"
    if sorted(q["criteria"].keys()) != sorted(LEVELS):
        return False, "criteria labels %r" % sorted(q["criteria"].keys())
    return True, "ok"


TOOL_REQUESTS = [i for i in (json.load(open(os.path.join(os.path.dirname(__file__), "eval_set.json"), encoding="utf-8"))["items"]) if i["split"] == "dev"][10:26]


def tool_prompt(request: str) -> list[dict]:
    return [
        {"role": "system", "content": "You are the routing brain of a coding harness. You never answer the user yourself: you call the decision_evaluate tool."},
        {"role": "user", "content": "Call decision_evaluate to find out how hard this request is.\nUse state = the request text (a plain string, legacy format, no contractVersion) and ONE choice question with id \"level\" "
                                    "whose criteria are exactly these labels, each with a short description: easy, medium, hard, none.\n\nRequest: " + request},
    ]


def find_exe() -> str:
    env = os.environ.get("LLAMA_SERVER_EXE")
    if env:
        return env
    import glob
    hits = glob.glob(os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\ggml.llamacpp_*\llama-server.exe"))
    if not hits:
        raise SystemExit("llama-server.exe not found")
    return hits[0]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--trials", type=int, default=3)
    ap.add_argument("--tool-trials", type=int, default=3)
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--out", default=None)
    ap.add_argument("--only", default=None, help="comma list of sections: perf,decisions,toolcall")
    ap.add_argument("--include-extra", action="store_true", help="also run the extension items of eval_set_extra.json (default: base set only, comparable with the published results)")
    a = ap.parse_args()
    m = REGISTRY["models"][a.model]
    sections = set((a.only or "perf,decisions,toolcall").split(","))
    out = a.out or os.path.join(ROOT, "docs", "engineering", "live", "data", f"model_eval_{a.model}.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    items = load_items(include_extra=a.include_extra)
    base = f"http://127.0.0.1:{a.port}"
    try:
        get(base + "/health", 1.0)
        raise SystemExit(f"something already answers on {a.port}; refusing to start a second server")
    except OSError:
        pass
    logdir = os.path.join(os.environ.get("TEMP", "."), f"model_eval_{a.model}")
    os.makedirs(logdir, exist_ok=True)
    cmd = [find_exe(), "--model", m["gguf"], "--alias", m["alias"], "--host", "127.0.0.1", "--port", str(a.port), "--ctx-size", str(m["ctx"]), "--jinja", "--reasoning", "off",
           "--threads", str(a.threads), "-ngl", "0"] + m["sampler"]
    res: dict = {"model": a.model, "display": m["display"], "gguf": m["gguf"], "file_bytes": os.path.getsize(m["gguf"]), "source": m["source"], "license": m["license"],
                 "cmd": cmd[1:], "started": time.strftime("%Y-%m-%dT%H:%M:%S"), "cpu_load_at_start_pct": psutil.cpu_percent(interval=1.0),
                 "free_ram_gb_at_start": round(psutil.virtual_memory().available / 2**30, 2),
                 "eval_set": {"fingerprint": fingerprint(items), "items": len(items), "include_extra": a.include_extra}}
    t0 = time.perf_counter()
    errf = open(os.path.join(logdir, "server.err.log"), "w")
    p = subprocess.Popen(cmd, stdout=open(os.path.join(logdir, "server.out.log"), "w"), stderr=errf, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    peak = [0]
    ps = psutil.Process(p.pid)

    def sample() -> None:
        try:
            peak[0] = max(peak[0], ps.memory_info().rss + sum(c.memory_info().rss for c in ps.children(recursive=True)))
        except psutil.Error:
            pass

    try:
        while True:
            try:
                if get(base + "/health", 2.0).get("status") == "ok":
                    break
            except OSError:
                pass
            if p.poll() is not None:
                raise SystemExit("server exited: see " + logdir)
            if time.perf_counter() - t0 > 400:
                raise SystemExit("server did not start in 400 s")
            time.sleep(0.25)
            sample()
        res["load_s"] = round(time.perf_counter() - t0, 1)
        props = get(base + "/props")
        res["props"] = {k: props.get(k) for k in ("model_alias", "build_info", "model_ftype")}
        res["chat_template_tools"] = {k: (props.get("chat_template_caps") or {}).get(k) for k in ("supports_tools", "supports_tool_calls", "supports_parallel_tool_calls", "supports_object_arguments")}
        sample()
        b = LlamaServerBackend(base, min_confidence=0.0, timeout_s=120.0)
        sample()

        if "perf" in sections:
            perf = []
            msgs = b._prefix("route") + [{"role": "user", "content": user_turn("route", {"request": "Fix the failing login test in src/auth.ts", "candidates": [{"app": x, "state": "connected", "via": "cli_headless", "tier": "balanced"} for x in DEFAULT_APPS]})}]
            for _ in range(a.trials):
                r = post(base + "/v1/chat/completions", {"messages": msgs, "max_tokens": 1, "temperature": 0, "cache_prompt": False, "chat_template_kwargs": {"enable_thinking": False}})
                sample()
                r2 = post(base + "/v1/chat/completions", {"messages": [{"role": "user", "content": "Write a short paragraph about why unit tests matter."}], "max_tokens": 128, "temperature": 0, "cache_prompt": False, "chat_template_kwargs": {"enable_thinking": False}})
                sample()
                perf.append({"prompt_tokens": r["timings"]["prompt_n"], "ttft_ms_cold": r["timings"]["prompt_ms"] + (r["timings"].get("predicted_ms") or 0),
                             "prefill_tps": r["timings"]["prompt_per_second"], "decode_tps": r2["timings"]["predicted_per_second"], "decoded": r2["timings"]["predicted_n"]})
            res["perf_trials"] = perf
            print("perf", json.dumps(perf[-1]), flush=True)

        if "decisions" in sections:
            rows = []
            for trial in range(a.trials):
                order = list(items)
                random.Random(7000 + trial).shuffle(order)
                for it in order:
                    if it["split"] == "dev" and trial > 0:
                        continue
                    apps = it.get("cands") or DEFAULT_APPS
                    b.last_confidence = None
                    g0 = b.guarded
                    t1 = time.perf_counter()
                    r = worker.decide(b, {"id": it["id"], "op": "decide", "task": "route", "request": it["request"], "candidates": [{"app": x} for x in apps]})
                    ms = round((time.perf_counter() - t1) * 1000)
                    sample()
                    rows.append({"id": it["id"], "split": it["split"], "trial": trial, "ms": ms, "conf": None if b.last_confidence is None else round(b.last_confidence, 5),
                                 "ok": bool(r.get("ok")), "err": None if r.get("ok") else r["error"]["code"], "reply": r.get("reply"), "apps": apps,
                                 "decision": (r.get("decision") or {}).get("decision"), "guard": r.get("guard"), "name_guarded": b.guarded > g0})
                print("trial", trial, "done", len(rows), "rows", flush=True)
            res["rows"] = rows

        if "toolcall" in sections:
            trials = []
            for t in range(a.tool_trials):
                ok, fails, lat = 0, [], []
                for i, it in enumerate(TOOL_REQUESTS):
                    t1 = time.perf_counter()
                    r = post(base + "/v1/chat/completions", {"messages": tool_prompt(it["request"]), "tools": [DECISION_TOOL], "tool_choice": "auto", "max_tokens": 400, "temperature": 0.3, "top_p": 0.95, "top_k": 20,
                                                              "seed": 1000 * t + i, "chat_template_kwargs": {"enable_thinking": False}})
                    lat.append(round((time.perf_counter() - t1) * 1000))
                    sample()
                    v, why = check_call(r, it["request"])
                    ok += v
                    if not v:
                        fails.append([it["request"][:60], why])
                trials.append({"valid": ok, "total": len(TOOL_REQUESTS), "fails": fails, "ms": lat})
                print("toolcall trial", t, ok, "/", len(TOOL_REQUESTS), flush=True)
            res["toolcall_nested"] = trials

        res["peak_rss_mb"] = round(peak[0] / 2**20, 1)
        res["cpu_load_at_end_pct"] = psutil.cpu_percent(interval=1.0)
        res["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    finally:
        p.terminate()
        try:
            p.wait(15)
        except Exception:  # noqa: BLE001
            p.kill()
    json.dump(res, open(out, "w", encoding="utf-8"), indent=1)
    print("wrote", out)


if __name__ == "__main__":
    main()
