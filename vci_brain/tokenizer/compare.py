"""
Compares tokenizer candidates (BPE and Unigram, several vocabulary sizes) on held-out text, on real
system data from this machine, and on speed, then applies a decision rule that was written BEFORE any
result existed:

  1. Score = weighted mean of tokens per 1,000 characters (lower is better), weights: technical text
     (VCI-format JSON, real router records, code, documentation, GitHub threads) 0.50, prose 0.25,
     conversational (Q&A, chat) 0.25; within a group every category counts equally.
  2. Algorithm: the one with the lower score at the same vocabulary size (checked at every size).
  3. Vocabulary size: the smallest size whose next-larger size improves the score by less than 8%.
     Larger vocabularies make the embedding table a bigger share of a small model's parameters, which is
     why the rule stops at the knee, and the share for vci-s is reported beside each size.

Real data stays on this machine: the report holds only counts (tokens, characters, timings), never text.

    python -m vci_brain.tokenizer.compare --budget-chars 40000000 --report vci_brain/tokenizer/reports/tokenizer_comparison.json
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import random
import sqlite3
import statistics
import sys
import time
from pathlib import Path

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")  # latency is measured per request, single-threaded

from vci_brain.config import PRESETS
from vci_brain.tokenizer.protocol_seed import build_seed
from vci_brain.tokenizer.tokenizer_config import TokenizerConfig
from vci_brain.tokenizer.train_tokenizer import CLEAN_DIR, ROOT, sample_corpus, save_tokenizer, train
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer

CATEGORY = {
    "wikipedia": "prose", "project_gutenberg": "prose", "pressbooks": "prose", "libretexts": "prose", "oercommons": "prose",
    "stackexchange": "qa", "ubuntu_irc": "chat", "github_archive": "github", "stackv2_edu_markdown": "code",
    "stackv2_edu_python": "code", "docs": "docs", "python_enhancement_proposals": "docs",
}
GROUPS = {"technical": ["vci_json", "runtime_real", "code", "docs", "github"], "prose": ["prose"], "conversational": ["qa", "chat"]}
GROUP_WEIGHT = {"technical": 0.50, "prose": 0.25, "conversational": 0.25}
KNEE = 0.08
HOME = Path.home()


# ---- evaluation texts ----------------------------------------------------------------------------------------


def held_out_texts(per_category: int = 150, cap: int = 4000, seed: int = 11, clean_dir: Path = CLEAN_DIR) -> dict[str, list[str]]:
    """Documents from the validation split (never used for training), per category."""
    rng = random.Random(seed)
    pools: dict[str, list[str]] = {}
    for source, category in CATEGORY.items():
        for shard in sorted((clean_dir / source).glob("*.jsonl.gz")):
            with gzip.open(shard, "rt", encoding="utf-8") as handle:
                for line in handle:
                    if '"split": "validation"' in line:  # cheap test before parsing
                        text = json.loads(line)["text"]
                        pools.setdefault(category, []).append(text[:cap] if len(text) <= cap else text[(start := rng.randrange(0, len(text) - cap)) : start + cap])
    return {category: rng.sample(texts, min(per_category, len(texts))) for category, texts in pools.items()}


def real_router_records() -> tuple[list[str], list[str]]:
    """(one text per agent connection record, whole-report texts) from this machine's router state."""
    entries: list[str] = []
    reports: list[str] = []
    connections = HOME / ".harness" / "cli-connections.json"
    if connections.exists():
        agents = json.loads(connections.read_text(encoding="utf-8")).get("agents", {})
        entries += [json.dumps(v, indent=1) for v in agents.values()]
        reports.append(json.dumps(agents, indent=1))
    pool = HOME / ".harness" / "model-pool.json"
    if pool.exists():
        models = list(json.loads(pool.read_text(encoding="utf-8")).get("models", {}).values())
        entries += [json.dumps(m, indent=1) for m in models[:300]]
    return entries, reports


def real_user_requests(limit: int = 300) -> list[str]:
    """The user's own recent messages from the local session database (read-only). Only token counts leave this function's callers."""
    db = HOME / ".harness" / "data" / "harness.db"
    if not db.exists():
        return []
    try:
        con = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
        columns = [r[1] for r in con.execute("PRAGMA table_info(messages)")]
        column = next((c for c in ("blocks_json", "blocks", "content_json") if c in columns), None)
        if column is None:
            return []
        out: list[str] = []
        for (raw,) in con.execute(f"SELECT {column} FROM messages WHERE role = 'user' ORDER BY rowid DESC LIMIT ?", (limit * 4,)):
            try:
                blocks = json.loads(raw)
            except (TypeError, json.JSONDecodeError):
                continue
            if any(b.get("kind") == "tool_result" for b in blocks):
                continue
            text = "\n".join(b.get("text", "") for b in blocks if b.get("kind") == "text" and "<harness_reminder>" not in b.get("text", "")).strip()
            if 3 <= len(text) <= 6000:
                out.append(text)
            if len(out) >= limit:
                break
        return out
    except sqlite3.Error:
        return []


def eval_sets() -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    sets = held_out_texts()
    sets["vci_json"] = build_seed(documents=300, seed=999)  # same vocabulary of identifiers, new random combinations
    entries, reports = real_router_records()
    sets["runtime_real"] = entries
    extra = {"router_reports": reports, "user_requests": real_user_requests()}
    return {k: v for k, v in sets.items() if v}, extra


# ---- measurement ---------------------------------------------------------------------------------------------


def _pct(values: list[float], q: float) -> float:
    return sorted(values)[min(len(values) - 1, int(q * len(values)))]


def measure(tok: VCITokenizer, texts: list[str]) -> dict:
    chars = tokens = single = 0
    ms: list[float] = []
    per_doc: list[int] = []
    for text in texts:
        started = time.perf_counter()
        ids = tok.encode(text)
        ms.append((time.perf_counter() - started) * 1000)
        chars += len(text)
        tokens += len(ids)
        per_doc.append(len(ids))
        single += sum(1 for piece in tok.token_strings(ids) if len(piece) == 1)
    return {
        "documents": len(texts), "characters": chars, "tokens": tokens,
        "tokens_per_1k_chars": round(1000 * tokens / max(1, chars), 2),
        "chars_per_token": round(chars / max(1, tokens), 3),
        "single_byte_token_share": round(single / max(1, tokens), 4),
        "tokens_per_document_p50": int(statistics.median(per_doc)), "tokens_per_document_p95": _pct(per_doc, 0.95), "tokens_per_document_max": max(per_doc),
        "encode_ms_p50": round(statistics.median(ms), 3), "encode_ms_p95": round(_pct(ms, 0.95), 3),
        "encode_mb_per_second": round(chars / 1e6 / (sum(ms) / 1000), 2) if sum(ms) else None,
    }


def weighted_score(per_category: dict[str, dict]) -> float:
    total = 0.0
    for group, categories in GROUPS.items():
        present = [per_category[c]["tokens_per_1k_chars"] for c in categories if c in per_category]
        if present:
            total += GROUP_WEIGHT[group] * statistics.mean(present)
    return round(total, 2)


def evaluate(directory: Path, sets: dict[str, list[str]], extra: dict[str, list[str]]) -> dict:
    tok = VCITokenizer(directory)
    per_category = {category: measure(tok, texts) for category, texts in sets.items()}
    vci_s = PRESETS["vci-s"].with_changes(vocab_size=tok.vocab_size)
    breakdown = vci_s.param_breakdown()
    out = {
        "vocab_size": tok.vocab_size, "per_category": per_category, "weighted_tokens_per_1k_chars": weighted_score(per_category),
        "vci_s_embedding_share": round(breakdown["token_embedding"] / vci_s.param_count(), 3), "vci_s_parameters": vci_s.param_count(),
    }
    if extra.get("user_requests"):
        m = measure(tok, extra["user_requests"])
        out["real_user_requests"] = {k: m[k] for k in ("documents", "tokens_per_document_p50", "tokens_per_document_p95", "tokens_per_document_max", "tokens_per_1k_chars")}
    if extra.get("router_reports"):
        m = measure(tok, extra["router_reports"])
        out["real_router_report"] = {k: m[k] for k in ("documents", "characters", "tokens", "tokens_per_1k_chars")}
    return out


def decide(results: list[dict]) -> dict:
    """The pre-registered rule: winner per size by score; then the knee over sizes for the winning algorithm."""
    by_size: dict[int, dict[str, float]] = {}
    for r in results:
        by_size.setdefault(r["vocab_size_requested"], {})[r["algorithm"]] = r["evaluation"]["weighted_tokens_per_1k_chars"]
    sizes = sorted(by_size)
    algorithms = sorted({a for s in by_size.values() for a in s})
    wins = {size: min(by_size[size], key=by_size[size].get) for size in sizes}
    overall = max(set(wins.values()), key=list(wins.values()).count)
    chosen = sizes[-1]
    for current, nxt in zip(sizes, sizes[1:]):
        gain = (by_size[current][overall] - by_size[nxt][overall]) / by_size[current][overall]
        if gain < KNEE:
            chosen = current
            break
    return {"rule": "lowest weighted tokens per 1k chars; smallest size whose next size gains under 8%", "scores_by_size": by_size, "winner_by_size": wins,
            "algorithm": overall, "vocab_size": chosen, "algorithms_compared": algorithms}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--budget-chars", type=int, default=40_000_000)
    parser.add_argument("--sizes", type=int, nargs="+", default=[8192, 16384, 32768])
    parser.add_argument("--algorithms", nargs="+", default=["bpe", "unigram"])
    parser.add_argument("--work", type=Path, default=ROOT / "vci_brain" / "artifacts" / "tokenizer_candidates")
    parser.add_argument("--report", type=Path, default=ROOT / "vci_brain" / "tokenizer" / "reports" / "tokenizer_comparison.json")
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")

    print("building the training sample and the held-out sets", flush=True)
    texts, sample = sample_corpus(args.budget_chars)
    sets, extra = eval_sets()
    print(f"training sample: {sample['documents']} documents, {sample['total_chars'] / 1e6:.1f}M chars; held-out: " + ", ".join(f"{k} {len(v)}" for k, v in sets.items()), flush=True)

    results = []
    for algorithm in args.algorithms:
        for size in args.sizes:
            config = TokenizerConfig(algorithm, size, "candidate")
            tokenizer, seconds = train(config, texts)
            directory = save_tokenizer(tokenizer, config, args.work / f"{algorithm}_{size}", sample, seconds)
            evaluation = evaluate(directory, sets, extra)
            results.append({"algorithm": algorithm, "vocab_size_requested": size, "training_seconds": round(seconds, 1), "evaluation": evaluation})
            print(f"  {algorithm:8} {size:6}: trained in {seconds:5.0f}s, weighted {evaluation['weighted_tokens_per_1k_chars']} tokens/1k chars, embedding share of vci-s {evaluation['vci_s_embedding_share']}", flush=True)

    report = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "training_sample": sample, "held_out_documents": {k: len(v) for k, v in sets.items()}, "results": results, "decision": decide(results)}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    print("decision:", json.dumps(report["decision"]), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
