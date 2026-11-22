"""
Summarises the download manifests: bytes and documents per source, and the license values seen, with
share-alike licenses called out. The numbers come from the manifest records, not from the source cards.

    python -m vci_brain.data.collection.summarize_manifest
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
MANIFESTS = ROOT / "vci_brain" / "data" / "manifests"


def share_alike(value: str) -> bool:
    v = value.lower()
    return "share-alike" in v or "by-sa" in v or "sharealike" in v or "gfdl" in v


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    raw = [json.loads(line) for line in (MANIFESTS / "raw_manifest.jsonl").read_text(encoding="utf-8").splitlines()]
    per_source: dict[str, dict] = defaultdict(lambda: {"files": 0, "bytes": 0, "uncompressed": 0, "documents": 0, "bundle": 0, "licenses": Counter(), "unreadable": 0, "incomplete_whole": 0})
    for r in raw:
        s = per_source[r["id"].split(":")[0]]
        s["files"] += 1
        s["bytes"] += r["bytes"]
        s["bundle"] = r["bundle"]
        if not r.get("readable", False):
            s["unreadable"] += 1
            continue
        s["uncompressed"] += r["uncompressed_bytes"]
        s["documents"] += r["documents"]
        s["licenses"].update(r["license_values_first_docs"])
        if not r["truncated_range"] and not r.get("stream_complete", False):
            s["incomplete_whole"] += 1

    print(f"{'source':26} {'bundle':>6} {'files':>5} {'download MB':>12} {'text MB':>9} {'documents':>10}  problems")
    totals = Counter()
    for name, s in sorted(per_source.items(), key=lambda kv: (kv[1]["bundle"], kv[0])):
        problems = []
        if s["unreadable"]:
            problems.append(f"{s['unreadable']} unreadable")
        if s["incomplete_whole"]:
            problems.append(f"{s['incomplete_whole']} whole files did not end cleanly")
        print(f"{name:26} {s['bundle']:>6} {s['files']:>5} {s['bytes'] / 1e6:12.1f} {s['uncompressed'] / 1e6:9.1f} {s['documents']:>10}  {', '.join(problems)}")
        totals["bytes"] += s["bytes"]
        totals["uncompressed"] += s["uncompressed"]
        totals["documents"] += s["documents"]
        totals[f"bytes_b{s['bundle']}"] += s["bytes"]
        totals[f"text_b{s['bundle']}"] += s["uncompressed"]
    print(f"{'TOTAL':26} {'':>6} {sum(s['files'] for s in per_source.values()):>5} {totals['bytes'] / 1e6:12.1f} {totals['uncompressed'] / 1e6:9.1f} {totals['documents']:>10}")
    print(f"  bundle 1: {totals['bytes_b1'] / 1e6:.0f} MB downloaded, {totals['text_b1'] / 1e6:.0f} MB of text;  bundle 2: {totals['bytes_b2'] / 1e6:.0f} MB downloaded, {totals['text_b2'] / 1e6:.0f} MB of text")

    print("\nLicense values seen in the first documents of each file (aggregated per source):")
    for name, s in sorted(per_source.items(), key=lambda kv: (kv[1]["bundle"], kv[0])):
        total = sum(s["licenses"].values()) or 1
        top = ", ".join(f"{(k[:42] + '...') if len(k) > 45 else k} {100 * v / total:.0f}%" for k, v in s["licenses"].most_common(4))
        sa = sum(v for k, v in s["licenses"].items() if share_alike(k)) / total
        print(f"  {name:26} share-alike {100 * sa:3.0f}% | {top}")

    docs_path = MANIFESTS / "docs_manifest.jsonl"
    if docs_path.exists():
        docs = [json.loads(line) for line in docs_path.read_text(encoding="utf-8").splitlines()]
        print(f"\nDocumentation repositories: {len(docs)}, {sum(d['text_files'] for d in docs)} text files, {sum(d['text_bytes'] for d in docs) / 1e6:.1f} MB")
        for d in docs:
            print(f"  {d['repo']:46} {d['text_files']:5} files {d['text_bytes'] / 1e6:6.1f} MB  {d['commit'][:10]}  {d['declared_license']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
