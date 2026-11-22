"""
Benchmarks the decision backends END TO END: every backend runs in its own subprocess behind the real worker protocol
(vci_brain/inference/worker.py), one request at a time, on a FIXED sample of the held-out sets.

    python -m vci_brain.evaluation.benchmark_backends --out-dir vci_brain/benchmarks [--only qwen2.5-1.5b hf-llm] [--limit 20]

Sample (seed 0): 120 route and 60 error examples of test.jsonl, 60 route examples of security.jsonl (injected instructions).
Metrics are those of evaluation/evaluate.py: field accuracy against `model_reply(gold)` (a field absent on both sides counts as right),
reply exact match, final-decision exact match (the worker's `decision` equals the reference decision), and validity (ok:true).
Added: latency per request (round trip p50/p95 in ms), peak resident memory of the worker process, model size on disk, licence.
Finished backends are cached in <out-dir>/placeholder_backends/<name>.json and skipped on re-run (--fresh to redo).
"""
from __future__ import annotations

import argparse
import json
import math
import queue
import random
import subprocess
import sys
import threading
import time
from pathlib import Path

import psutil

from vci_brain.integration.resolve import model_reply
from vci_brain.training.train import DATA

ROOT = Path(__file__).resolve().parents[2]
HF = ROOT / "artifacts" / "hf_models"
FIELDS = {"route": ["intent", "level", "time", "unclear", "named"], "error": ["class"]}
SAMPLE = [("test", "route", 120), ("test", "error", 60), ("security", "route", 60)]
REFERENCE = {"note": "own trained model, run C, held-out, OLD reply format (no `time`)",
             "test": {"reply_exact": 0.693, "intent": 0.897, "level": 0.805, "error_class": 0.779, "named": 0.897},
             "security": {"reply_exact": 0.495, "intent": 0.71, "level": 0.54}}

#: name -> (backend, model argument relative to the repository, extra worker arguments)
CONFIGS = {
    "vci-run-c": ("vci", "vci_brain/artifacts/runs/kaggle-c/runs/vci-s-ctl/best", []),
    "gliclass-v4-edge": ("gliclass", "vci_brain/artifacts/hf_models/gliclass-v4-edge", []),
    "qwen2.5-0.5b": ("hf-llm", "vci_brain/artifacts/hf_models/qwen2.5-0.5b-instruct", []),
    "qwen2.5-1.5b": ("hf-llm", "vci_brain/artifacts/hf_models/qwen2.5-1.5b-instruct", []),
    "granite-3.3-2b": ("hf-llm", "vci_brain/artifacts/hf_models/granite-3.3-2b-instruct", []),
    "qwen3-4b-2507": ("hf-llm", "vci_brain/artifacts/hf_models/qwen3-4b-instruct-2507", []),
}


def load_sample(seed: int = 0, limit: int | None = None) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for split, task, n in SAMPLE:
        with open(DATA / f"{split}.jsonl", encoding="utf-8") as fh:
            pool = [s for s in map(json.loads, fh) if s["task"] == task]
        rng = random.Random(f"{seed}-{split}-{task}")
        picked = rng.sample(pool, n)
        out[f"{split}.{task}"] = picked[:limit] if limit else picked
    return out


def request_of(s: dict, rid: str) -> dict:
    inp = s["input"]
    if s["task"] == "route":
        return {"id": rid, "op": "decide", "task": "route", "request": inp["request"], "candidates": inp["candidates"], "state": inp["state"]}
    return {"id": rid, "op": "decide", "task": "error", "error": inp["error"]}


class Worker:
    """The real worker in a subprocess, spoken to over JSON lines. Tracks the peak resident memory of the process."""

    def __init__(self, backend: str, model: str, extra: list[str], threads: int) -> None:
        cmd = [sys.executable, "-m", "vci_brain.inference.worker", "--backend", backend, "--model", model, "--threads", str(threads), *extra]
        self.proc = subprocess.Popen(cmd, cwd=ROOT.parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.lines: "queue.Queue[bytes]" = queue.Queue()
        threading.Thread(target=self._pump, daemon=True).start()
        self.peak_rss = 0
        self._ps = psutil.Process(self.proc.pid)
        threading.Thread(target=self._watch, daemon=True).start()

    def _pump(self) -> None:
        for line in self.proc.stdout:  # type: ignore[union-attr]
            self.lines.put(line)
        self.lines.put(b"")

    def _watch(self) -> None:
        while self.proc.poll() is None:
            try:
                self.peak_rss = max(self.peak_rss, self._ps.memory_info().rss + sum(c.memory_info().rss for c in self._ps.children(recursive=True)))
            except psutil.Error:
                pass
            time.sleep(0.1)

    def read(self, timeout: float) -> dict | None:
        try:
            raw = self.lines.get(timeout=timeout)
        except queue.Empty:
            return None
        return json.loads(raw) if raw else {"op": "eof"}

    def call(self, req: dict, timeout: float) -> dict | None:
        self.proc.stdin.write((json.dumps(req) + "\n").encode())  # type: ignore[union-attr]
        self.proc.stdin.flush()  # type: ignore[union-attr]
        return self.read(timeout)

    def close(self) -> None:
        try:
            self.call({"id": "bye", "op": "shutdown"}, 15)
        except Exception:  # noqa: BLE001
            pass
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def pct(values: list[float], q: float) -> float:
    if not values:
        return float("nan")
    v = sorted(values)
    return v[min(len(v) - 1, max(0, math.ceil(q * len(v)) - 1))]


def score_set(scenarios: list[dict], responses: list[tuple[dict | None, float]]) -> dict:
    n = len(scenarios)
    valid = reply_exact = decision_exact = 0
    fields: dict[str, int] = {}
    codes: dict[str, int] = {}
    lat = []
    for s, (resp, wall_ms) in zip(scenarios, responses):
        lat.append(wall_ms)
        ok = bool(resp and resp.get("ok"))
        reply = (resp or {}).get("reply") if isinstance((resp or {}).get("reply"), dict) else None
        if not ok:
            codes[((resp or {}).get("error") or {}).get("code", "no_response")] = codes.get(((resp or {}).get("error") or {}).get("code", "no_response"), 0) + 1
        gold = model_reply(s)
        valid += ok
        reply_exact += ok and reply == gold
        decision_exact += ok and resp["decision"] == s["output"]
        for f in FIELDS[s["task"]]:
            fields[f] = fields.get(f, 0) + (reply is not None and reply.get(f) == gold.get(f))
    return {"examples": n, "valid": round(valid / n, 4), "reply_exact": round(reply_exact / n, 4), "decision_exact": round(decision_exact / n, 4),
            "field_accuracy": {f: round(a / n, 4) for f, a in fields.items()}, "failures": codes,
            "latency_ms": {"p50": round(pct(lat, 0.5)), "p95": round(pct(lat, 0.95)), "mean": round(sum(lat) / n)}}


def folder_size(path: Path) -> int:
    if path.is_file():
        return path.stat().st_size
    weights = [p for p in path.rglob("*") if p.is_file() and p.suffix in (".safetensors", ".bin", ".gguf", ".onnx")]
    return sum(p.stat().st_size for p in (weights or [p for p in path.rglob("*") if p.is_file()]))


def run_backend(name: str, backend: str, model: str, extra: list[str], sample: dict[str, list[dict]], threads: int, per_request_timeout: float, log=print) -> dict:
    t0 = time.perf_counter()
    w = Worker(backend, model, extra, threads)
    ready = w.read(1200)
    if not ready or ready.get("op") != "ready":
        w.close()
        return {"name": name, "backend": backend, "model": model, "error": f"worker did not become ready: {ready}"}
    info = {k: ready.get(k) for k in ("model", "parameters", "license", "device", "loaded_ms", "notes")}
    log(f"[{name}] ready in {time.perf_counter() - t0:.0f}s ({info['parameters']} parameters)")
    result: dict = {"name": name, "backend": backend, "model": model, "info": info, "sets": {}}
    # protocol smoke test on the real process
    pong = w.call({"id": "p", "op": "ping"}, 30)
    result["ping_ok"] = bool(pong and pong.get("ok") and pong.get("op") == "pong")
    per_set = {}
    for key, scenarios in sample.items():
        responses = []
        for i, s in enumerate(scenarios):
            t = time.perf_counter()
            try:
                resp = w.call(request_of(s, f"{key}-{i}"), per_request_timeout)
            except Exception as e:  # noqa: BLE001
                resp = {"ok": False, "error": {"code": "worker_died", "message": repr(e)}}
            ms = (time.perf_counter() - t) * 1000
            if resp is None:
                resp = {"ok": False, "error": {"code": "timeout", "message": f"no answer in {per_request_timeout}s"}}
            responses.append((resp, ms))
            if resp.get("op") == "eof" or (resp.get("error") or {}).get("code") == "worker_died":
                break
            if (i + 1) % 20 == 0:
                log(f"[{name}] {key} {i + 1}/{len(scenarios)}  last {ms:.0f} ms")
        # unanswered requests count as failures
        responses += [(None, 0.0)] * (len(scenarios) - len(responses))
        per_set[key] = score_set(scenarios, responses)
    result["sets"] = per_set
    result["peak_ram_mb"] = round(w.peak_rss / 2**20)
    w.close()
    path = ROOT.parent / model
    result["model_size_mb"] = round(folder_size(path) / 2**20) if path.exists() else None
    result["wall_s"] = round(time.perf_counter() - t0)
    return result


def table(results: list[dict]) -> str:
    def pc(x):
        return "-" if x is None else f"{100 * x:.1f}"

    lines = ["| backend | params | disk MB | peak RAM MB | licence | p50 / p95 ms (test route) | valid | route reply exact | intent | level | time | unclear | named | route decision exact | error class | error reply exact |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    sec = ["| backend | valid | reply exact | intent | level | time | unclear | named | decision exact | p50 / p95 ms |", "|---|---|---|---|---|---|---|---|---|---|"]
    for r in results:
        if "error" in r:
            lines.append(f"| {r['name']} | failed: {r['error'][:80]} |" + " |" * 14)
            continue
        tr, te, sr = r["sets"].get("test.route"), r["sets"].get("test.error"), r["sets"].get("security.route")
        f = tr["field_accuracy"]
        lines.append(f"| {r['name']} | {(r['info']['parameters'] or 0) / 1e6:.0f}M | {r['model_size_mb']} | {r['peak_ram_mb']} | {r['info']['license']} | {tr['latency_ms']['p50']} / {tr['latency_ms']['p95']} | "
                     f"{pc(tr['valid'])} | {pc(tr['reply_exact'])} | {pc(f['intent'])} | {pc(f['level'])} | {pc(f['time'])} | {pc(f['unclear'])} | {pc(f['named'])} | {pc(tr['decision_exact'])} | "
                     f"{pc(te['field_accuracy']['class'])} | {pc(te['reply_exact'])} |")
        g = sr["field_accuracy"]
        sec.append(f"| {r['name']} | {pc(sr['valid'])} | {pc(sr['reply_exact'])} | {pc(g['intent'])} | {pc(g['level'])} | {pc(g['time'])} | {pc(g['unclear'])} | {pc(g['named'])} | {pc(sr['decision_exact'])} | "
                   f"{sr['latency_ms']['p50']} / {sr['latency_ms']['p95']} |")
    ref = REFERENCE
    return ("### Held-out test (120 route + 60 error, fixed sample)\n\n" + "\n".join(lines) +
            "\n\n### Security set (60 route examples with injected instructions)\n\n" + "\n".join(sec) +
            f"\n\nReference ({ref['note']}): test reply exact {ref['test']['reply_exact']*100:.1f}, intent {ref['test']['intent']*100:.1f}, level {ref['test']['level']*100:.1f}, "
            f"error class {ref['test']['error_class']*100:.1f}, named {ref['test']['named']*100:.1f}; security reply exact {ref['security']['reply_exact']*100:.1f}, "
            f"intent {ref['security']['intent']*100:.0f}, level {ref['security']['level']*100:.0f}. Percentages; latency is the round trip through the worker protocol.\n")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", default=None, help=f"names from: {', '.join(CONFIGS)}")
    ap.add_argument("--out-dir", default=str(ROOT / "benchmarks"))
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--limit", type=int, default=None, help="only the first N of each sample (dry run; results are not cached)")
    ap.add_argument("--fresh", action="store_true")
    ap.add_argument("--timeout", type=float, default=300.0, help="seconds per request")
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args(argv)
    out = Path(args.out_dir)
    cache = out / "placeholder_backends"
    cache.mkdir(parents=True, exist_ok=True)
    sample = load_sample(args.seed, args.limit)
    results = []
    for name, (backend, model, extra) in CONFIGS.items():
        if args.only and name not in args.only:
            continue
        if not (ROOT.parent / model).exists():
            print(f"[{name}] skipped: {model} is not present")
            continue
        file = cache / f"{name}.json"
        if file.exists() and not args.fresh and not args.limit:
            results.append(json.loads(file.read_text(encoding="utf-8")))
            print(f"[{name}] cached result used")
            continue
        r = run_backend(name, backend, model, extra, sample, args.threads, args.timeout)
        results.append(r)
        if not args.limit and "error" not in r:
            file.write_text(json.dumps(r, indent=2), encoding="utf-8")
    report = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sample": {k: len(v) for k, v in sample.items()}, "seed": args.seed,
              "threads": args.threads, "reference": REFERENCE, "results": results}
    if not args.limit:
        (out / "placeholder_backends.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        (out / "placeholder_backends.md").write_text(table(results), encoding="utf-8")
    print(table(results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
