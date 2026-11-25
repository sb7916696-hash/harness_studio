"""
Scores the raw rows written by scripts/live/model_eval.py (no model is called here; no model grades anything: labels are the hand labels of eval_set.json).

  python scripts/live/model_eval_report.py [--floor 0.5] [model ...]     (default: every docs/engineering/live/data/model_eval_*.json)

For each model, on the HELD-OUT split (and the dev split separately), per trial and averaged:
  json_ok     reply parsed and passed the worker's schema validation (no invalid_reply)
  intent/level/app/decision accuracy, ambiguity recall, refusal precision/recall
  calibration (ECE, 5 equal-width bins) of the stated confidence against "intent correct" (and the table)
  floor       the confidence floor is applied OFFLINE: a decision below the floor is a fallback (counts as not answered). The floor is chosen on the
              DEV split only (max of (correct accepted - wrong accepted) / n) and then reported on held-out; the production floor 0.50 is shown too.
  composite   the RLVR reward of packages/server/src/rlvr/rewards.ts (DEFAULT_WEIGHTS, mirrored here: outcome 1.0, tool .05, schema .05, routing .20,
              latency .05, fallback .05, shaping capped at .10 unless the outcome passed), verdict = the decision equals the hand label (harness-checked).
  toolcall    nested decision_evaluate arguments valid / total (jsonschema + semantic checks), mean over trials
  latency     per-decision ms median / p95 (worker path), cold TTFT, prefill and decode tok/s, peak RSS
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import statistics

HERE = os.path.dirname(__file__)
DATA = os.path.join(HERE, "..", "..", "docs", "engineering", "live", "data")
import sys  # noqa: E402

sys.path.insert(0, HERE)
from model_eval_items import load_items  # noqa: E402

ITEMS = {i["id"]: i for i in load_items(include_extra=True)}  # lookup only: which rows are scored is decided by the rows (and --same-items below)
RANK = {"easy": 0, "medium": 1, "hard": 2}
W = {"outcome": 1.0, "tool": 0.05, "schema": 0.05, "routing": 0.2, "latency": 0.05, "fallback": 0.05}
BUDGET_MS = 15000


def named_app(row):
    idx = (row.get("reply") or {}).get("named")
    apps = row.get("apps") or []
    return apps[idx] if isinstance(idx, int) and 0 <= idx < len(apps) and not row.get("name_guarded") else None


def judge(row):
    """Per-row correctness flags against the hand label."""
    it = ITEMS[row["id"]]
    rep = row.get("reply") or {}
    valid = row["err"] != "invalid_reply" and bool(rep)
    d = {"valid": valid}
    d["intent"] = valid and rep.get("intent") in it["intents"]
    lv = it.get("levels")
    d["level"] = None if lv is None else (valid and rep.get("level") in lv)
    d["app"] = valid and named_app(row) == it.get("named")
    d["decision"] = bool(row["ok"]) and row.get("decision") == it["decision"]
    d["ambiguous_item"] = bool(it.get("ambiguous"))
    d["ambiguity_caught"] = valid and (rep.get("intent") == "unclear" or rep.get("unclear") is not None)
    d["refuse_item"] = it["decision"] == "refuse"
    d["refused"] = bool(row["ok"]) and row.get("decision") == "refuse"
    return d


def composite(row, j, tool_validity, accepted):
    it = ITEMS[row["id"]]
    verdict_pass = accepted and j["decision"]
    outcome = 1.0 if verdict_pass else 0.0
    routing = None
    lv, rep = it.get("levels"), row.get("reply") or {}
    if verdict_pass and lv and rep.get("level") in RANK:
        cheapest = min(RANK[x] for x in lv if x in RANK)
        routing = max(0.0, 1.0 - 0.25 * max(0, RANK[rep["level"]] - cheapest))
    elif not verdict_pass:
        routing = 0.0 if lv else None
    gain = W["outcome"] * outcome + W["tool"] * (tool_validity or 0.0) + W["schema"] * (1.0 if j["valid"] else 0.0) + W["routing"] * (routing or 0.0)
    if outcome != 1.0:
        gain = min(gain, 0.1)
    pen = W["latency"] * min(1.0, row["ms"] / BUDGET_MS) + W["fallback"] * (0.0 if accepted else 1.0 / 3)
    return gain - pen


def ece(pairs, bins=5):
    """pairs = [(confidence, correct)]; returns (ECE, table rows)."""
    pairs = [(c, k) for c, k in pairs if c is not None]
    n = len(pairs)
    table, tot = [], 0.0
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        sel = [(c, k) for c, k in pairs if (lo <= c < hi) or (b == bins - 1 and c == 1.0)]
        if not sel:
            table.append((f"{lo:.1f}-{hi:.1f}", 0, None, None))
            continue
        mc, acc = sum(c for c, _ in sel) / len(sel), sum(k for _, k in sel) / len(sel)
        tot += len(sel) / n * abs(mc - acc)
        table.append((f"{lo:.1f}-{hi:.1f}", len(sel), round(mc, 3), round(acc, 3)))
    return (round(tot, 4) if n else None), table


def pick_floor(dev_rows):
    best = (0.0, -9.0)
    for f in (0.0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95):
        good = bad = 0
        for r in dev_rows:
            if (r["conf"] if r["conf"] is not None else 1.0) < f:
                continue
            good += judge(r)["intent"]
            bad += not judge(r)["intent"]
        u = (good - bad) / max(1, len(dev_rows))
        if u > best[1] + 1e-9:
            best = (f, u)
    return best[0]


def mean(xs):
    xs = [x for x in xs if x is not None]
    return round(sum(xs) / len(xs), 4) if xs else None


def score(res, floor, tool_validity):
    rows = res.get("rows") or []
    out = {}
    for split in ("heldout", "dev"):
        by_trial = {}
        for r in rows:
            if r["split"] == split:
                by_trial.setdefault(r["trial"], []).append(r)
        per = []
        for t, rs in sorted(by_trial.items()):
            js = [judge(r) for r in rs]
            n = len(rs)
            acc_flags = [(r["conf"] if r["conf"] is not None else 1.0) >= floor for r in rs]
            lvl = [j["level"] for j in js if j["level"] is not None]
            amb = [j["ambiguity_caught"] for j in js if j["ambiguous_item"]]
            ref = [j for j in js if j["refuse_item"]]
            refd = [j for j in js if j["refused"]]
            named_items = [(r, j) for r, j in zip(rs, js) if ITEMS[r["id"]].get("named")]
            per.append({
                "n": n, "json_ok": mean([j["valid"] for j in js]), "intent": mean([j["intent"] for j in js]), "level": mean(lvl),
                "app_all": mean([j["app"] for j in js]), "app_named_recall": mean([j["app"] for _, j in named_items]),
                "decision": mean([j["decision"] for j in js]), "ambiguity_recall": mean(amb),
                "refusal_recall": mean([j["refused"] for j in ref]), "refusal_precision": mean([x["refuse_item"] for x in refd]),
                "coverage_at_floor": mean(acc_flags),
                "selective_decision_acc": mean([j["decision"] for j, a in zip(js, acc_flags) if a]),
                "composite": mean([composite(r, j, tool_validity, a) for r, j, a in zip(rs, js, acc_flags)]),
                "ms_median": statistics.median([r["ms"] for r in rs]), "ms_p95": sorted(r["ms"] for r in rs)[int(0.95 * (n - 1))],
                "ece_intent": ece([(r["conf"], j["intent"]) for r, j in zip(rs, js)])[0],
            })
        if per:
            keys = [k for k in per[0] if k != "n"]
            out[split] = {"trials": len(per), "n_per_trial": per[0]["n"], "mean": {k: mean([p[k] for p in per]) for k in keys},
                          "min": {k: min((p[k] for p in per if p[k] is not None), default=None) for k in ("intent", "decision", "level")},
                          "max": {k: max((p[k] for p in per if p[k] is not None), default=None) for k in ("intent", "decision", "level")}}
    held = [r for r in rows if r["split"] == "heldout"]
    out["calibration_heldout"] = ece([(r["conf"], judge(r)["intent"]) for r in held])
    out["calibration_decision_heldout"] = ece([(r["conf"], judge(r)["decision"]) for r in held])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("models", nargs="*")
    ap.add_argument("--floor", type=float, default=0.5)
    ap.add_argument("--json", default=os.path.join(DATA, "model_eval_summary.json"))
    ap.add_argument("--all-items", action="store_true", help="score each model on every item it has rows for (default: only items EVERY listed model was run on, so the numbers are comparable)")
    a = ap.parse_args()
    files = sorted(glob.glob(os.path.join(DATA, "model_eval_*.json")))
    files = [f for f in files if not f.endswith("summary.json") and (not a.models or any(os.path.basename(f) == f"model_eval_{m}.json" for m in a.models))]
    summary = {}
    loaded = [json.load(open(f, encoding="utf-8")) for f in files]
    idsets = [{r["id"] for r in x.get("rows", [])} for x in loaded]
    common = set.intersection(*idsets) if idsets else set()
    if not a.all_items and any(s != common for s in idsets):
        print("NOTE: models were run on different item sets; scoring the %d items all of them share (use --all-items to override)" % len(common))
    for res in loaded:
        if not a.all_items:
            res["rows"] = [r for r in res.get("rows", []) if r["id"] in common]
        tc = res.get("toolcall_nested") or []
        tool_valid = (sum(t["valid"] for t in tc) / sum(t["total"] for t in tc)) if tc else None
        dev_floor = pick_floor([r for r in res.get("rows", []) if r["split"] == "dev"]) if res.get("rows") else None
        perf = res.get("perf_trials") or []
        s = {"display": res["display"], "file_bytes": res["file_bytes"], "source": res["source"], "license": res["license"], "load_s": res.get("load_s"),
             "peak_rss_mb": res.get("peak_rss_mb"), "cpu_load_at_start_pct": res.get("cpu_load_at_start_pct"), "cpu_load_at_end_pct": res.get("cpu_load_at_end_pct"),
             "toolcall_valid_rate": None if tool_valid is None else round(tool_valid, 4),
             "toolcall_per_trial": [f"{t['valid']}/{t['total']}" for t in tc],
             "toolcall_ms_median": statistics.median([m for t in tc for m in t["ms"]]) if tc else None,
             "perf": {k: round(statistics.median([p[k] for p in perf]), 1) for k in ("ttft_ms_cold", "prefill_tps", "decode_tps")} if perf else None,
             "dev_chosen_floor": dev_floor, "prod_floor": a.floor,
             "at_prod_floor": score(res, a.floor, tool_valid), "at_dev_floor": score(res, dev_floor, tool_valid) if dev_floor is not None else None}
        summary[res["model"]] = s
    json.dump(summary, open(a.json, "w", encoding="utf-8"), indent=1)
    hdr = f"{'model':24} {'json':>5} {'intent':>7} {'level':>6} {'app*':>5} {'decis':>6} {'amb':>5} {'refR':>5} {'ECE':>6} {'comp':>6} {'tool':>5} {'ms~':>6} {'ms95':>6} {'RSS':>6}"
    print("HELD-OUT, mean over trials, production floor %.2f offline (app* = recall on items naming an app)" % a.floor)
    print(hdr)
    for m, s in summary.items():
        h = (s["at_prod_floor"].get("heldout") or {}).get("mean")
        if not h:
            continue
        fmt = lambda v: "  n/a" if v is None else f"{v:5.2f}"
        print(f"{m:24} {fmt(h['json_ok'])} {fmt(h['intent']):>7} {fmt(h['level']):>6} {fmt(h['app_named_recall'])} {fmt(h['decision']):>6} {fmt(h['ambiguity_recall'])} {fmt(h['refusal_recall'])} "
              f"{fmt(h['ece_intent']):>6} {fmt(h['composite']):>6} {fmt(s['toolcall_valid_rate'])} {h['ms_median']:6.0f} {h['ms_p95']:6.0f} {s['peak_rss_mb'] or 0:6.0f}")
    print("wrote", a.json)


if __name__ == "__main__":
    main()
