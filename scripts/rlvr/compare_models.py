"""
Paired comparison of two models on the held-out items with the SAME report logic as scripts/live/model_eval_report.py (same judge, same RLVR
composite reward, same offline confidence floor). Stdlib only; no model is called; reads two raw files written by scripts/live/model_eval.py.

  python scripts/rlvr/compare_models.py qwen3.5-4b my-model [--floor 0.5] [--split heldout] [--boot 2000] [--json out.json]

Output per metric: both means, the paired difference, a 95% bootstrap interval of the difference (items resampled, seed fixed) and, for
decision accuracy, an exact McNemar test on the items where exactly one model was right. "Better" is only claimed when the interval
excludes 0; with 70 held-out items a difference under about 0.10 usually does not (see docs/engineering/RLVR_TRAINING_READINESS.md).
BotPsy and Qwen3.5 4B are just two names here: any raw file model_eval_<name>.json works, so a new model joins by running model_eval.py once.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "live"))
import model_eval_report as R  # noqa: E402


def per_item(res: dict, floor: float, split: str) -> dict[str, dict]:
    tc = res.get("toolcall_nested") or []
    tool = (sum(t["valid"] for t in tc) / sum(t["total"] for t in tc)) if tc else None
    acc: dict[str, list[dict]] = {}
    for r in res.get("rows", []):
        if r["split"] != split:
            continue
        j = R.judge(r)
        accepted = (r["conf"] if r["conf"] is not None else 1.0) >= floor
        acc.setdefault(r["id"], []).append({"decision": 1.0 if j["decision"] else 0.0, "intent": 1.0 if j["intent"] else 0.0,
                                            "composite": R.composite(r, j, tool, accepted), "ms": r["ms"]})
    return {i: {k: sum(x[k] for x in v) / len(v) for k in v[0]} for i, v in acc.items()}


def mcnemar_exact(b: int, c: int) -> float:
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    p = sum(math.comb(n, i) for i in range(k + 1)) / 2**n
    return min(1.0, 2 * p)


def boot_ci(diffs: list[float], n_boot: int, seed: int = 7) -> tuple[float, float]:
    rng = random.Random(seed)
    m = len(diffs)
    means = sorted(sum(diffs[rng.randrange(m)] for _ in range(m)) / m for _ in range(n_boot))
    return means[int(0.025 * n_boot)], means[int(0.975 * n_boot) - 1]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("a", help="model name, reads docs/engineering/live/data/model_eval_<a>.json (or a path)")
    ap.add_argument("b")
    ap.add_argument("--floor", type=float, default=0.5)
    ap.add_argument("--split", default="heldout", choices=["heldout", "dev"])
    ap.add_argument("--boot", type=int, default=2000)
    ap.add_argument("--json", default=None)
    a = ap.parse_args()

    def load(x: str) -> dict:
        p = x if os.path.exists(x) else os.path.join(R.DATA, "model_eval_%s.json" % x)
        return json.load(open(p, encoding="utf-8"))

    A, B = per_item(load(a.a), a.floor, a.split), per_item(load(a.b), a.floor, a.split)
    common = sorted(set(A) & set(B))
    if len(common) < len(A) or len(common) < len(B):
        print("NOTE: item sets differ (%s %d, %s %d); comparing the %d shared items" % (a.a, len(A), a.b, len(B), len(common)))
    if not common:
        print("no shared items")
        return 2
    out = {"a": a.a, "b": a.b, "split": a.split, "n_items": len(common), "floor": a.floor, "metrics": {}}
    print("%s vs %s on %d %s items (floor %.2f)" % (a.a, a.b, len(common), a.split, a.floor))
    print("%-12s %8s %8s %8s   %s" % ("metric", a.a[:8], a.b[:8], "b - a", "95% bootstrap CI of the difference"))
    for k in ("decision", "intent", "composite"):
        d = [B[i][k] - A[i][k] for i in common]
        lo, hi = boot_ci(d, a.boot)
        ma, mb = sum(A[i][k] for i in common) / len(common), sum(B[i][k] for i in common) / len(common)
        verdict = "b better" if lo > 0 else "a better" if hi < 0 else "no clear difference"
        print("%-12s %8.3f %8.3f %+8.3f   [%+.3f, %+.3f]  %s" % (k, ma, mb, mb - ma, lo, hi, verdict))
        out["metrics"][k] = {"a": ma, "b": mb, "diff": mb - ma, "ci": [lo, hi], "verdict": verdict}
    only_a = sum(1 for i in common if A[i]["decision"] >= 0.5 > B[i]["decision"])
    only_b = sum(1 for i in common if B[i]["decision"] >= 0.5 > A[i]["decision"])
    p = mcnemar_exact(only_a, only_b)
    print("decision, exact McNemar: only %s right on %d items, only %s right on %d, p = %.3f" % (a.a, only_a, a.b, only_b, p))
    out["mcnemar"] = {"only_a": only_a, "only_b": only_b, "p": p}
    if a.json:
        json.dump(out, open(a.json, "w", encoding="utf-8"), indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
