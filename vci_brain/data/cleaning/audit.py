"""
Audits the FINAL cleaned shards, independently of the code that produced them.

Checks, per source, and reports COUNTS only (never the matched text):
  - invariants: every document has non-empty text, a recognised license, a valid split, a unique id;
  - residual known-shape secrets and personal data: the scrubber is run again over the output and anything it
    still finds is a bug or a gap;
  - high-entropy tokens: long mixed letter-digit strings with high Shannon entropy, which catch credentials
    in shapes no pattern knows. This is a heuristic with false positives (hashes, ids, encoded names), so a
    rate per million characters is reported rather than a pass/fail.

    python -m vci_brain.data.cleaning.audit --workers 8
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from vci_brain.data.cleaning.scrub import ENTROPY_BITS, entropy, scrub  # noqa: F401  (re-exported for the tests)

ROOT = Path(__file__).resolve().parents[3]
CLEAN = ROOT / "vci_brain" / "artifacts" / "data" / "clean" / "clean"
DEFAULT_REPORT = ROOT / "vci_brain" / "data" / "reports" / "clean_audit.json"
_CANDIDATE = re.compile(r"[A-Za-z0-9_\-+=]{24,}")


def looks_like_credential(token: str) -> bool:
    return bool(re.search(r"\d", token) and re.search(r"[A-Za-z]", token) and entropy(token) >= ENTROPY_BITS)


def audit_shard(path: Path) -> dict:
    counts: Counter[str] = Counter()
    licenses: Counter[str] = Counter()
    ids: list[str] = []
    for line in gzip.open(path, "rt", encoding="utf-8"):
        record = json.loads(line)
        text = record["text"]
        counts["documents"] += 1
        counts["characters"] += len(text)
        ids.append(record["id"])
        licenses[record["license"]] += 1
        if record["share_alike"]:
            counts["share_alike_documents"] += 1
            counts["share_alike_characters"] += len(text)
        counts[f"split_{record['split']}"] += 1
        if not text.strip():
            counts["invariant_empty_text"] += 1
        if "UNKNOWN" in record["license"] or not record["license"]:
            counts["invariant_unknown_license"] += 1
        if record["split"] not in ("train", "validation"):
            counts["invariant_bad_split"] += 1
        _, residual = scrub(text, "generic")
        for name, n in residual.items():
            counts[f"residual_{name}"] += n
        for match in _CANDIDATE.finditer(text):
            if looks_like_credential(match.group(0)):
                counts["high_entropy_tokens"] += 1
    return {"source": path.parent.name, "counts": dict(counts), "licenses": dict(licenses), "ids": ids}


def run(workers: int, clean_dir: Path = CLEAN) -> dict:
    shards = sorted(clean_dir.rglob("*.jsonl.gz"))
    started = time.time()
    with ProcessPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(audit_shard, shards))
    per_source: dict[str, dict] = {}
    seen: set[str] = set()
    duplicate_ids = 0
    for r in results:
        entry = per_source.setdefault(r["source"], {"counts": Counter(), "licenses": Counter()})
        entry["counts"].update(r["counts"])
        entry["licenses"].update(r["licenses"])
        for doc_id in r["ids"]:
            if doc_id in seen:
                duplicate_ids += 1
            seen.add(doc_id)
    totals: Counter[str] = Counter()
    for entry in per_source.values():
        totals.update(entry["counts"])
    for entry in per_source.values():
        entry["counts"] = dict(entry["counts"])
        entry["licenses"] = dict(entry["licenses"].most_common())
        chars = entry["counts"].get("characters", 0) or 1
        entry["high_entropy_per_million_chars"] = round(1e6 * entry["counts"].get("high_entropy_tokens", 0) / chars, 2)
    return {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "seconds": round(time.time() - started, 1), "shards": len(shards),
            "invariant_duplicate_ids": duplicate_ids, "totals": dict(totals), "per_source": per_source}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    report = run(args.workers)
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    t = report["totals"]
    violations = {k: v for k, v in t.items() if k.startswith(("invariant_", "residual_"))}
    print(f"audited {t.get('documents', 0)} documents in {report['seconds']}s; invariant/residual findings: {violations or 'none'}; duplicate ids {report['invariant_duplicate_ids']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
