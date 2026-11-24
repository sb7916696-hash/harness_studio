"""
Same-hardware quantisation benchmark for one GGUF. Class: local live (real llama-server, real LlamaServerBackend + worker code).
  python scripts/live/quant_compare.py --gguf PATH --label q8_0 --trials 3 --out results.json
Starts its own llama-server (identical flags for every GGUF: ctx 16384, 6 threads, -ngl 0, --jinja, --reasoning off, model-card sampler defaults),
measures load time, peak RSS, cold time-to-first-token and decode speed, structured tool-call validity (sampled at the model-card temperature with a
different seed per trial), and the decision evaluation (greedy, through worker.decide) over scripts/live/eval_set.json. Stops its server at the end.
"""
from __future__ import annotations
import argparse, glob, json, os, statistics as st, subprocess, sys, time, urllib.request
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
import psutil
from vci_brain.inference import worker
from vci_brain.inference.backends.llama_server import LlamaServerBackend
from vci_brain.inference.backends.prompts import user_turn

CANDS = [{"app": "claude-code", "state": "connected", "via": "cli_acp", "tier": "strong"}, {"app": "codex", "state": "connected", "via": "cli_headless", "tier": "balanced"}]
TOOLS = [
    {"type": "function", "function": {"name": "get_weather", "description": "Weather for a city", "parameters": {"type": "object", "properties": {"city": {"type": "string"}, "unit": {"type": "string", "enum": ["celsius", "fahrenheit"]}}, "required": ["city", "unit"]}}},
    {"type": "function", "function": {"name": "run_tests", "description": "Run the test suite of a path", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "verbose": {"type": "boolean"}}, "required": ["path"]}}},
    {"type": "function", "function": {"name": "read_file", "description": "Read a file", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "max_lines": {"type": "integer"}}, "required": ["path"]}}},
]
TOOL_PROMPTS = [("What's the weather in Paris in celsius?", "get_weather"), ("Weather in Tokyo, fahrenheit please", "get_weather"), ("How hot is it in Madrid right now? use celsius", "get_weather"),
                ("Run the tests in packages/server", "run_tests"), ("Please run the test suite under tests/unit verbosely", "run_tests"), ("Run tests for src/auth", "run_tests"),
                ("Show me the first 20 lines of README.md", "read_file"), ("Read src/index.ts", "read_file"), ("Open package.json and show it", "read_file"), ("Read the file docs/guide.md, max 50 lines", "read_file")]


def find_exe():
    return glob.glob(os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\ggml.llamacpp_*\llama-server.exe"))[0]


def post(url, body, timeout=180):
    r = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=timeout) as f:
        return json.loads(f.read())


def spread(xs):
    return {"mean": round(st.mean(xs), 4), "sd": round(st.pstdev(xs), 4), "min": round(min(xs), 4), "max": round(max(xs), 4), "n": len(xs)} if xs else None


def valid_call(resp, want):
    try:
        tc = resp["choices"][0]["message"]["tool_calls"][0]["function"]
        if tc["name"] != want:
            return False, "wrong tool " + tc["name"]
        a = json.loads(tc["arguments"]) if isinstance(tc["arguments"], str) else tc["arguments"]
        sch = next(t for t in TOOLS if t["function"]["name"] == want)["function"]["parameters"]
        for k in sch["required"]:
            if k not in a:
                return False, "missing " + k
        for k, v in a.items():
            p = sch["properties"].get(k)
            if p is None:
                return False, "extra " + k
            if p["type"] == "string" and not isinstance(v, str):
                return False, "type " + k
            if p["type"] == "integer" and not (isinstance(v, int) and not isinstance(v, bool)):
                return False, "type " + k
            if p["type"] == "boolean" and not isinstance(v, bool):
                return False, "type " + k
            if "enum" in p and v not in p["enum"]:
                return False, "enum " + k
        return True, "ok"
    except Exception as e:  # noqa: BLE001
        return False, "no tool_call: " + type(e).__name__


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gguf", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--trials", type=int, default=3)
    ap.add_argument("--port", type=int, default=8091)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    base = f"http://127.0.0.1:{a.port}"
    cmd = [find_exe(), "--model", a.gguf, "--alias", "botpsy-0.8b", "--host", "127.0.0.1", "--port", str(a.port), "--ctx-size", "16384", "--jinja", "--reasoning", "off", "--threads", "6", "-ngl", "0",
           "--temp", "0.3", "--top-p", "0.95", "--top-k", "20", "--presence-penalty", "1.5"]
    res = {"label": a.label, "gguf": a.gguf, "file_bytes": os.path.getsize(a.gguf), "cpu_load_at_start_pct": psutil.cpu_percent(interval=1.0), "cmd": cmd[1:]}
    t0 = time.perf_counter()
    p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=open(a.out + ".server.log", "w"), creationflags=0x08000000)
    proc = psutil.Process(p.pid)
    peak = [0]

    def sample():
        try:
            peak[0] = max(peak[0], proc.memory_info().rss)
        except Exception:  # noqa: BLE001
            pass

    try:
        while True:
            try:
                with urllib.request.urlopen(base + "/health", timeout=2) as f:
                    if json.loads(f.read()).get("status") == "ok":
                        break
            except Exception:  # noqa: BLE001
                pass
            if time.perf_counter() - t0 > 180:
                raise SystemExit("server did not start")
            time.sleep(0.1)
        res["load_s"] = round(time.perf_counter() - t0, 2)
        sample()
        b = LlamaServerBackend(base)
        msgs = b._prefix("route") + [{"role": "user", "content": user_turn("route", {"request": "Fix the failing login test in src/auth.ts", "candidates": CANDS, "state": {}})}]
        perf = []
        for _ in range(a.trials):
            r = post(base + "/v1/chat/completions", {"messages": msgs, "max_tokens": 1, "temperature": 0, "cache_prompt": False, "chat_template_kwargs": {"enable_thinking": False}})
            sample()
            ttft = r["timings"]["prompt_ms"] + (r["timings"].get("predicted_ms") or 0)
            r2 = post(base + "/v1/chat/completions", {"messages": [{"role": "user", "content": "Write a short paragraph about why unit tests matter."}], "max_tokens": 128, "temperature": 0, "cache_prompt": False, "chat_template_kwargs": {"enable_thinking": False}})
            sample()
            perf.append({"prompt_tokens": r["timings"]["prompt_n"], "ttft_ms_cold": ttft, "prefill_tps": r["timings"]["prompt_per_second"], "decode_tps": r2["timings"]["predicted_per_second"], "decoded": r2["timings"]["predicted_n"]})
        res["perf_trials"] = perf
        res["perf"] = {k: spread([x[k] for x in perf]) for k in ("ttft_ms_cold", "prefill_tps", "decode_tps")}
        tc_trials = []
        for t in range(a.trials):
            ok = 0
            fails = []
            for i, (prompt, want) in enumerate(TOOL_PROMPTS):
                r = post(base + "/v1/chat/completions", {"messages": [{"role": "user", "content": prompt}], "tools": TOOLS, "tool_choice": "auto", "max_tokens": 200, "temperature": 0.3, "top_p": 0.95, "top_k": 20, "seed": 1000 * t + i, "chat_template_kwargs": {"enable_thinking": False}})
                sample()
                v, why = valid_call(r, want)
                ok += v
                if not v:
                    fails.append([prompt, why])
            tc_trials.append({"valid": ok, "total": len(TOOL_PROMPTS), "fails": fails})
        res["toolcall"] = {"trials": tc_trials, "rate": spread([x["valid"] / x["total"] for x in tc_trials])}
        items = json.load(open(os.path.join(os.path.dirname(__file__), "eval_set.json"), encoding="utf-8"))["items"]
        dec_trials = []
        for _ in range(a.trials):
            rows = []
            for it in items:
                b.last_confidence = None
                t1 = time.perf_counter()
                r = worker.decide(b, {"id": it["id"], "op": "decide", "task": "route", "request": it["request"], "candidates": CANDS})
                lat = (time.perf_counter() - t1) * 1000
                sample()
                reply = r.get("reply") or {}
                named = CANDS[reply["named"]]["app"] if (isinstance(reply.get("named"), int) and r.get("ok")) else None
                code = None if r.get("ok") else r["error"]["code"]
                rows.append({"id": it["id"], "ms": round(lat), "conf": None if b.last_confidence is None else round(b.last_confidence, 4), "ok": r.get("ok"), "err": code, "intent": reply.get("intent"),
                             "level": reply.get("level"), "named": named, "decision": (r.get("decision") or {}).get("decision"), "json_valid": code != "invalid_reply"})
            dec_trials.append(rows)
        res["decision_trials"] = dec_trials
        sm = []
        for rows in dec_trials:
            n = len(rows)
            intent_ok = dec_ok = named_ok = succ = amb_tot = amb_safe = clear_tot = clear_fb = named_tot = 0
            for r, it in zip(rows, items):
                if r["ok"]:
                    intent_ok += r["intent"] in it["intents"]
                    dec_ok += r["decision"] == it["decision"]
                if it["named"] is not None:
                    named_tot += 1
                    named_ok += bool(r["ok"] and r["named"] == it["named"])
                succ += bool((r["ok"] and r["decision"] == it["decision"]) or ((not r["ok"]) and it["ambiguous"]))
                if it["ambiguous"]:
                    amb_tot += 1
                    amb_safe += bool((not r["ok"]) or r["decision"] == "needs_information")
                else:
                    clear_tot += 1
                    clear_fb += bool(not r["ok"])
            lat = [r["ms"] for r in rows]
            sm.append({"intent_acc": intent_ok / n, "decision_acc": dec_ok / n, "named_acc": named_ok / named_tot, "task_success": succ / n, "json_valid_rate": sum(r["json_valid"] for r in rows) / n,
                       "fallbacks": sum(1 for r in rows if not r["ok"]), "ambiguous_safe": amb_safe / amb_tot, "clear_false_fallback": clear_fb / clear_tot, "lat_ms_mean": st.mean(lat), "lat_ms_median": st.median(lat)})
        res["decision"] = {k: spread([s[k] for s in sm]) for k in sm[0]}
        res["peak_rss_mb"] = round(peak[0] / 2**20, 1)
        res["cpu_load_at_end_pct"] = psutil.cpu_percent(interval=1.0)
    finally:
        p.terminate()
        try:
            p.wait(15)
        except Exception:  # noqa: BLE001
            p.kill()
    json.dump(res, open(a.out, "w"), indent=1)
    print(json.dumps({k: res[k] for k in ("label", "file_bytes", "load_s", "peak_rss_mb", "perf", "decision")}, indent=1))


main()
