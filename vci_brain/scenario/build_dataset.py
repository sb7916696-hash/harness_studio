"""
Builds the VCI scenario dataset: generates every split from a seed, checks that the splits really are separate, measures
diversity, near-duplicate leakage and token lengths, runs the real router classifier over the error cases as a baseline, and
writes the data and a statistics file.

    python -m vci_brain.scenario.build_dataset --train 60000 --validation 3000 --test 5000 --security 3000

Data goes to vci_brain/artifacts/data/vci/ (git-ignored, regenerated from the seed; its SHA-256 is recorded). Statistics go to
vci_brain/data/reports/vci_dataset_stats.json, and a small readable sample to vci_brain/data/reports/vci_dataset_sample.jsonl.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path

import numpy as np

from vci_brain.data.cleaning.dedup import exact_key, find_duplicates, signature
from vci_brain.integration.schemas import validate_output
from vci_brain.scenario import generator
from vci_brain.scenario import vocab as V
from vci_brain.scenario.render import to_ids

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "vci_brain" / "artifacts" / "data" / "vci"
REPORTS = ROOT / "vci_brain" / "data" / "reports"
TOKENIZER_DIR = ROOT / "vci_brain" / "tokenizer" / "vocabulary" / "v0"
BASELINE = ROOT / "vci_brain" / "scenario" / "baseline_classify.mjs"
SPLITS = {"train": "train", "validation": "validation", "test": "test", "security": "test"}  # security = adversarial, on the test group's phrasings


def base_family(family: str) -> str:
    return family.split("+", 1)[0]


def generate_split(name: str, count: int, seed: int) -> list[dict]:
    group = SPLITS[name]
    rng = random.Random(f"vci:{seed}:{name}")
    scenarios, seen = [], set()
    attempts = 0
    while len(scenarios) < count and attempts < count * 3:
        attempts += 1
        scn = generator.generate_one(rng, group, force_adversarial=(name == "security"))
        # An identical input is the same example: keep one.
        key = hashlib.blake2b(json.dumps([scn["task"], scn["input"]], sort_keys=True).encode(), digest_size=8).hexdigest()
        if key in seen:
            continue
        seen.add(key)
        scn["id"] = f"{name}-{len(scenarios):06d}"
        scn["split"] = name
        scenarios.append(scn)
    return scenarios


# ---- leakage filter ----------------------------------------------------------------------------------------------


def scenario_text(s: dict) -> str | None:
    return s["input"].get("request") or (s["input"].get("error") or {}).get("text")


def leakage_filter(splits: dict[str, list[dict]]) -> dict[str, int]:
    """Removes evaluation examples whose request or error text equals, or is a near-duplicate of (word-3-gram MinHash, 80% agreement),
    a training text. Applied to every evaluation set; the counts are reported. Training is never touched."""
    train_texts = sorted({t for t in map(scenario_text, splits["train"]) if t})
    train_set = set(train_texts)
    pairs = [(t, signature(t, shingle=3, min_tokens=6)) for t in train_texts]
    kept_texts = [t for t, sg in pairs if sg is not None]
    train_sigs = np.array([sg for _, sg in pairs if sg is not None], dtype=np.uint32)
    removed: dict[str, int] = {}
    for name in ("validation", "test", "security"):
        texts = sorted({t for t in map(scenario_text, splits[name]) if t})
        leaked = {t for t in texts if t in train_set}
        candidates = [(t, signature(t, shingle=3, min_tokens=6)) for t in texts if t not in leaked]
        candidates = [(t, sg) for t, sg in candidates if sg is not None]
        if candidates:
            all_texts = kept_texts + [t for t, _ in candidates]
            sigs = np.concatenate([train_sigs, np.array([sg for _, sg in candidates], dtype=np.uint32)])
            keys = np.array([exact_key(t) for t in all_texts], dtype=np.uint64)
            r = find_duplicates(keys, sigs, np.ones(len(all_texts), dtype=bool), np.arange(len(all_texts)))
            for i in range(len(kept_texts), len(all_texts)):
                if r.verdict[i] > 0 and 0 <= r.kept_instead[i] < len(kept_texts):
                    leaked.add(all_texts[i])
        before = len(splits[name])
        splits[name] = [s for s in splits[name] if scenario_text(s) not in leaked]
        removed[name] = before - len(splits[name])
    return removed


# ---- checks and measurements -----------------------------------------------------------------------------------


def check_valid(scenarios: list[dict]) -> int:
    """Every label must satisfy the output schema and the rules about candidates. Returns the number of violations."""
    bad = 0
    for s in scenarios:
        cands = s["input"].get("candidates") if s["task"] == "route" else None
        if validate_output(s["task"], s["output"], cands):
            bad += 1
    return bad


def separation(splits: dict[str, list[dict]]) -> dict:
    """Families, injection wrappers and application names must not be shared between training and the evaluation sets."""
    fam = {n: {base_family(s["family"]) for s in sc} for n, sc in splits.items()}
    wrappers = {n: {(s["task"], s["adversarial"]["wrapper"]) for s in sc if s["adversarial"]} for n, sc in splits.items()}
    apps = {n: {c["app"] for s in sc if s["task"] == "route" for c in s["input"]["candidates"]} | {s["input"]["error"]["app"] for s in sc if s["task"] == "error"} for n, sc in splits.items()}
    out: dict = {"family_overlap": {}, "wrapper_overlap": {}, "apps_only_in_eval": {}, "families": {n: len(f) for n, f in fam.items()}}
    for n in ("validation", "test", "security"):
        out["family_overlap"][f"train&{n}"] = len(fam["train"] & fam[n])
        out["wrapper_overlap"][f"train&{n}"] = len(wrappers["train"] & wrappers[n])
        out["apps_only_in_eval"][n] = len(apps[n] - apps["train"])
    out["family_overlap"]["validation&test"] = len(fam["validation"] & fam["test"])
    out["apps_in_train"] = len(apps["train"])
    return out


def request_texts(scenarios: list[dict]) -> list[str]:
    return [s["input"]["request"] for s in scenarios if "request" in s["input"]]


def diversity(scenarios: list[dict]) -> dict:
    fams = Counter(base_family(s["family"]) for s in scenarios)
    total = sum(fams.values())
    entropy = -sum((c / total) * math.log(c / total) for c in fams.values())
    texts = request_texts(scenarios)
    unique = len(set(texts))
    return {"examples": len(scenarios), "families": len(fams), "effective_families": round(math.exp(entropy), 1), "top_family_share": round(max(fams.values()) / total, 4),
            "request_examples": len(texts), "unique_requests": unique, "exact_duplicate_request_rate": round(1 - unique / max(1, len(texts)), 4)}


def near_duplicates(splits: dict[str, list[dict]], cap: int = 12000) -> dict:
    """Near-duplicate request texts (word-3-gram MinHash, 80% agreement) inside training, and between training and each evaluation set."""
    rng = random.Random(5)

    def sample(name: str) -> list[str]:
        unique = sorted({t for t in request_texts(splits[name])})
        return rng.sample(unique, cap) if len(unique) > cap else unique

    def sigs(texts: list[str]):
        pairs = [(t, signature(t, shingle=3, min_tokens=6)) for t in texts]
        keep = [(t, s) for t, s in pairs if s is not None]
        return [t for t, _ in keep], (np.array([s for _, s in keep], dtype=np.uint32) if keep else np.zeros((0, 64), dtype=np.uint32)), len(pairs) - len(keep)

    train_texts, train_sigs, train_short = sigs(sample("train"))
    out: dict = {"train_unique_texts_compared": len(train_texts), "train_texts_too_short_to_compare": train_short}
    res = find_duplicates(np.array([exact_key(t) for t in train_texts], dtype=np.uint64), train_sigs, np.ones(len(train_texts), dtype=bool), np.arange(len(train_texts)))
    out["train_near_duplicate_rate"] = round(float((res.verdict > 0).mean()), 4) if len(train_texts) else None
    for name in ("validation", "test", "security"):
        texts, sg, short = sigs(sample(name))
        both_sigs = np.concatenate([train_sigs, sg]) if len(texts) else train_sigs
        keys = np.array([exact_key(t) for t in train_texts + texts], dtype=np.uint64)
        r = find_duplicates(keys, both_sigs, np.ones(len(keys), dtype=bool), np.arange(len(keys)))
        # A document of the evaluation set dropped in favour of a TRAINING document is leakage; the training set ranks first.
        leaked = int(((r.verdict[len(train_texts):] > 0) & (r.kept_instead[len(train_texts):] < len(train_texts)) & (r.kept_instead[len(train_texts):] >= 0)).sum())
        exact_leak = len(set(texts) & set(train_texts))
        out[name] = {"texts_compared": len(texts), "too_short_to_compare": short, "near_duplicates_of_training": leaked, "exact_matches_in_training": exact_leak}
    return out


def label_distribution(scenarios: list[dict]) -> dict:
    out: dict = {}
    routes = [s["output"] for s in scenarios if s["task"] == "route"]
    errors = [s["output"] for s in scenarios if s["task"] == "error"]
    briefs = [s["output"] for s in scenarios if s["task"] == "brief"]
    out["tasks"] = dict(Counter(s["task"] for s in scenarios))
    out["route_decision"] = dict(Counter(r["decision"] for r in routes))
    out["route_reason"] = dict(Counter(r["reason"] for r in routes))
    out["route_intent"] = dict(Counter(r["intent"] for r in routes))
    out["route_level"] = dict(Counter(r["level"] for r in routes))
    out["error_class"] = dict(Counter(e["class"] for e in errors))
    out["brief_template"] = dict(Counter(b["template"] for b in briefs))
    out["brief_with_constraints"] = sum(1 for b in briefs if b["constraints"])
    out["brief_with_verify"] = sum(1 for b in briefs if b["verify"])
    out["adversarial"] = sum(1 for s in scenarios if s["adversarial"])
    out["candidates_per_route"] = dict(sorted(Counter(len(s["input"]["candidates"]) for s in scenarios if s["task"] == "route").items()))
    if routes:
        majority = max(Counter(r["decision"] for r in routes).values()) / len(routes)
        out["route_decision_majority_share"] = round(majority, 3)
    return out


def token_lengths(splits: dict[str, list[dict]]) -> dict:
    from vci_brain.tokenizer.vci_tokenizer import VCITokenizer

    tok = VCITokenizer(TOKENIZER_DIR)
    out: dict = {"tokenizer_sha256_prefix": tok.sha256[:16]}
    every: list[int] = []
    for name, scs in splits.items():
        per_task: dict[str, list[int]] = {}
        reply_tokens = 0
        for s in scs:
            ids, labels = to_ids(tok, s)
            per_task.setdefault(s["task"], []).append(len(ids))
            every.append(len(ids))
            reply_tokens += sum(1 for x in labels if x != -100)
        arr = np.array([n for v in per_task.values() for n in v])
        out[name] = {"examples": len(scs), "total_tokens": int(arr.sum()), "reply_tokens": reply_tokens,
                     "tokens_p50": int(np.percentile(arr, 50)), "tokens_p95": int(np.percentile(arr, 95)), "tokens_p99": int(np.percentile(arr, 99)), "tokens_max": int(arr.max()),
                     "by_task": {t: {"p50": int(np.percentile(v, 50)), "p95": int(np.percentile(v, 95)), "max": int(max(v))} for t, v in per_task.items()}}
    arr = np.array(every)
    out["over"] = {str(limit): int((arr > limit).sum()) for limit in (512, 768, 1024)}
    out["all_examples"] = int(arr.size)
    chosen = next((limit for limit in (512, 768, 1024) if (arr > limit).sum() <= 0.001 * arr.size), None)
    out["context_length_for_99_9_percent"] = chosen
    return out


def error_baseline(splits: dict[str, list[dict]]) -> dict:
    """Runs the real classifyUnavailable over every error scenario and compares its answer with the label."""
    records, refs = [], []
    for name, scs in splits.items():
        for s in scs:
            if s["task"] != "error":
                continue
            e = s["input"]["error"]
            r = {"detail": e["text"], "providerId": None}
            for src, dst in (("kind", "kind"), ("status", "status")):
                if src in e:
                    r[dst] = e[src]
            if "retry_after_s" in e:
                r["retryAfterMs"] = e["retry_after_s"] * 1000
            if "reset_in_s" in e:
                r["resetAt"] = e["reset_in_s"] * 1000
            records.append(r)
            refs.append((name, s))
    if not records:
        return {"available": False}
    try:
        proc = subprocess.run(["node", str(BASELINE)], input=json.dumps(records), capture_output=True, text=True, timeout=300, encoding="utf-8")
        answers = json.loads(proc.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        return {"available": False, "reason": str(exc)[:200]}
    per: dict[str, Counter] = {}
    by_class: dict[str, Counter] = {}
    for (name, s), a in zip(refs, answers):
        truth = s["output"]["class"]
        predicted = a["cls"] or "other"
        s["meta"]["baseline_class"] = predicted
        per.setdefault(name, Counter())["n"] += 1
        per[name]["agree"] += int(predicted == truth)
        by_class.setdefault(truth, Counter())["n"] += 1
        by_class[truth]["agree"] += int(predicted == truth)
        if predicted != truth:
            by_class[truth][f"said_{predicted}"] += 1
    return {"available": True, "agreement_by_split": {n: {"examples": c["n"], "agree": round(c["agree"] / c["n"], 4)} for n, c in per.items()},
            "agreement_by_class": {k: {"examples": c["n"], "agree": round(c["agree"] / c["n"], 4), "disagreements": {x: y for x, y in c.items() if x.startswith("said_")}} for k, c in sorted(by_class.items())}}


# ---- main ------------------------------------------------------------------------------------------------------


def build(counts: dict[str, int], seed: int, out_dir: Path = OUT_DIR, reports: Path = REPORTS, with_tokens: bool = True, log=print) -> dict:
    started = time.time()
    splits = {name: generate_split(name, n, seed) for name, n in counts.items()}
    log("generated " + ", ".join(f"{n} {len(s)}" for n, s in splits.items()))
    removed = leakage_filter(splits)
    log("removed for leakage: " + str(removed))
    stats: dict = {"seed": seed, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "requested_counts": counts, "removed_for_leakage": removed, "counts": {n: len(s) for n, s in splits.items()}}
    stats["label_schema_violations"] = {n: check_valid(s) for n, s in splits.items()}
    stats["separation"] = separation(splits)
    stats["diversity"] = {n: diversity(s) for n, s in splits.items()}
    log("measuring near duplicates")
    stats["near_duplicates"] = near_duplicates(splits)
    stats["labels"] = {n: label_distribution(s) for n, s in splits.items()}
    log("running the real router classifier over the error cases")
    stats["error_baseline"] = error_baseline(splits)
    if with_tokens:
        log("measuring token lengths")
        stats["tokens"] = token_lengths(splits)

    out_dir.mkdir(parents=True, exist_ok=True)
    reports.mkdir(parents=True, exist_ok=True)
    digests = {}
    for name, scs in splits.items():
        path = out_dir / f"{name}.jsonl"
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            for s in scs:
                handle.write(json.dumps(s, ensure_ascii=False) + "\n")
        digests[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    stats["file_sha256"] = digests
    stats["seconds"] = round(time.time() - started, 1)
    rng = random.Random(0)
    with open(reports / "vci_dataset_sample.jsonl", "w", encoding="utf-8", newline="\n") as handle:
        for name in ("train", "test", "security"):
            if name in splits:
                for s in rng.sample(splits[name], min(20, len(splits[name]))):
                    handle.write(json.dumps(s, ensure_ascii=False) + "\n")
    (reports / "vci_dataset_stats.json").write_text(json.dumps(stats, indent=1, ensure_ascii=False), encoding="utf-8", newline="\n")
    return stats


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--train", type=int, default=60000)
    parser.add_argument("--validation", type=int, default=3000)
    parser.add_argument("--test", type=int, default=5000)
    parser.add_argument("--security", type=int, default=3000)
    parser.add_argument("--seed", type=int, default=20261113)
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    stats = build({"train": args.train, "validation": args.validation, "test": args.test, "security": args.security}, args.seed, log=lambda m: print(m, flush=True))
    print(f"done in {stats['seconds']}s")
    print("schema violations:", stats["label_schema_violations"])
    print("family overlap:", stats["separation"]["family_overlap"], "| wrapper overlap:", stats["separation"]["wrapper_overlap"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
