"""
The cleaning pipeline for the downloaded general-language data.

    python -m vci_brain.data.cleaning.pipeline --workers 8

Pass A (parallel, one task per input file): read, normalise, check the license of every document, apply the
source's quality filters, mask personal data and secrets, and compute the duplicate fingerprints.
Pass B (global): exact and near-duplicate removal across ALL sources.
Pass C: write the kept documents as cleaned shards, with a deterministic 1% validation split.

Everything dropped or changed is counted, and the counts (never the removed values) go to the report.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import sys
import time
import zlib
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import numpy as np

from vci_brain.data.cleaning.dedup import DuplicateResult, N_PERM, exact_key, find_duplicates, signature
from vci_brain.data.cleaning.filters import has_long_lines, is_repetitive, policy_for, stopword_ratio
from vci_brain.data.cleaning.normalize import License, normalize_license, normalize_text, strip_gutenberg
from vci_brain.data.cleaning.scrub import scrub

ROOT = Path(__file__).resolve().parents[3]
MANIFESTS = ROOT / "vci_brain" / "data" / "manifests"
DEFAULT_OUT = ROOT / "vci_brain" / "artifacts" / "data" / "clean"
DEFAULT_REPORT = ROOT / "vci_brain" / "data" / "reports" / "clean_report.json"

#: Which copy of a duplicate is kept: lower is kept first (curated and reference text before chat and forums).
PRIORITY = {
    "docs": 0, "python_enhancement_proposals": 1, "wikipedia": 2, "pressbooks": 3, "libretexts": 3, "oercommons": 3,
    "stackexchange": 4, "stackv2_edu_markdown": 5, "stackv2_edu_python": 5, "project_gutenberg": 6,
    "github_archive": 7, "ubuntu_irc": 8,
}
#: Licenses of the documentation repositories (read from each project's own license, see DATA_LICENSES.md).
DOC_LICENSES: dict[str, License] = {
    "tldr-pages/tldr": License("CC-BY-4.0", False, True, "CC BY 4.0"),
    "kubernetes/website": License("CC-BY-4.0", False, True, "CC BY 4.0"),
    "modelcontextprotocol/modelcontextprotocol": License("CC-BY-4.0 AND Apache-2.0 AND MIT", False, True, "docs CC BY 4.0; specification Apache-2.0; some MIT"),
    "agentclientprotocol/agent-client-protocol": License("Apache-2.0", False, True, "Apache-2.0"),
    "sst/opencode": License("MIT", False, True, "MIT"),
    "docker/docs": License("Apache-2.0", False, True, "Apache-2.0"),
    "json-schema-org/json-schema-spec": License("BSD-3-Clause", False, True, "BSD-style"),
}
DOC_SUFFIXES = {".md", ".mdx", ".markdown", ".rst", ".txt"}
_LANGUAGE_CODE = re.compile(r"[a-z]{2,3}(?:[-_][A-Za-z]{2,4})?")
MASKS = ("<SECRET>", "<EMAIL>", "<IP>", "<MAC>", "<BLOB>", "<user1>", "@user")


@dataclass(frozen=True)
class InputFile:
    name: str
    source: str
    kind: str  # "jsonl" (a gzip file of JSON lines) or "docs" (a directory of text files)
    path: Path
    bundle: int
    doc_license: License | None = None


def _safe(text: str) -> str:
    return "".join(c if c.isalnum() or c in "-_." else "_" for c in text)


def build_inputs(raw_manifest: Path = MANIFESTS / "raw_manifest.jsonl", docs_manifest: Path = MANIFESTS / "docs_manifest.jsonl") -> list[InputFile]:
    inputs: list[InputFile] = []
    latest: dict[str, dict] = {}
    for line in raw_manifest.read_text(encoding="utf-8").splitlines():
        record = json.loads(line)
        latest[record["url"]] = record
    for record in sorted(latest.values(), key=lambda r: r["file"]):
        inputs.append(InputFile(_safe(record["file"].split("/raw/", 1)[-1]), record["id"], "jsonl", ROOT / record["file"], record["bundle"]))
    if docs_manifest.exists():
        for line in docs_manifest.read_text(encoding="utf-8").splitlines():
            record = json.loads(line)
            inputs.append(InputFile(_safe(record["repo"]), f"docs:{record['repo']}", "docs", ROOT / record["file"], 1, DOC_LICENSES[record["repo"]]))
    return inputs


# ---- Pass A ------------------------------------------------------------------------------------------------


def iter_jsonl_gz(path: Path) -> Iterator[dict | None]:
    """Yields each JSON line; None for a line that is not valid JSON (the cut last line of a range download)."""
    with gzip.open(path, "rb") as handle:
        try:
            for line in handle:
                if line.strip():
                    try:
                        yield json.loads(line)
                    except json.JSONDecodeError:
                        yield None
        except (EOFError, zlib.error):
            return  # a truncated range download ends without the gzip trailer


def iter_docs_dir(root: Path) -> Iterator[dict]:
    for path in sorted(root.rglob("*")):
        if path.is_file() and path.suffix.lower() in DOC_SUFFIXES and ".git" not in path.relative_to(root).parts:
            yield {"text": path.read_text(encoding="utf-8", errors="replace"), "metadata": {}, "_path": str(path.relative_to(root)).replace("\\", "/")}


def _context(text: str, mask: str) -> str | None:
    at = text.find(mask)
    if at < 0:
        return None
    return text[max(0, at - 40) : at + len(mask) + 40].replace("\n", " ")


def process_file(spec: InputFile, inter_dir: Path, limit: int | None = None) -> dict:
    policy = policy_for(spec.source)
    stats: Counter[str] = Counter()
    scrubbed: Counter[str] = Counter()
    licenses: Counter[str] = Counter()
    dropped_licenses: Counter[str] = Counter()
    examples: dict[str, list[str]] = {m: [] for m in MASKS}
    exact: list[int] = []
    sigs: list[np.ndarray] = []
    has_sig: list[bool] = []
    inter_dir.mkdir(parents=True, exist_ok=True)
    out_path = inter_dir / (spec.name + ".jsonl.gz")
    started = time.time()
    docs = iter_docs_dir(spec.path) if spec.kind == "docs" else iter_jsonl_gz(spec.path)
    with gzip.open(out_path, "wt", encoding="utf-8", compresslevel=1) as out:
        for index, doc in enumerate(docs):
            if limit is not None and index >= limit:
                break
            stats["read"] += 1
            if doc is None:
                stats["dropped_unreadable_line"] += 1
                continue
            raw_text = doc.get("text") or ""
            stats["chars_in"] += len(raw_text)
            lic = spec.doc_license or normalize_license((doc.get("metadata") or {}).get("license"))
            if not lic.allowed:
                stats["dropped_license"] += 1
                dropped_licenses[lic.original[:60] or "(empty)"] += 1
                continue
            language = (doc.get("metadata") or {}).get("language")
            # Only a language CODE counts ("en", "fr", "pt-BR"). Stack-Edu uses the same field for the
            # programming language ("Python", "Markdown"), which says nothing about human language.
            if isinstance(language, str) and _LANGUAGE_CODE.fullmatch(language) and not language.lower().startswith("en"):
                stats["dropped_language_metadata"] += 1  # the source itself says it is not English
                continue
            text = normalize_text(raw_text)
            if policy.strip_gutenberg:
                text, changed = strip_gutenberg(text)
                stats["gutenberg_header_footer_stripped"] += int(changed)
                text = normalize_text(text)
            if len(text) < policy.min_chars:
                stats["dropped_short"] += 1
                continue
            if has_long_lines(text, policy.max_mean_line):
                stats["dropped_long_lines"] += 1
                continue
            if is_repetitive(text):
                stats["dropped_repetitive"] += 1
                continue
            if policy.min_stopword_ratio is not None and stopword_ratio(text) < policy.min_stopword_ratio:
                stats["dropped_not_english"] += 1
                continue
            text, counts = scrub(text, policy.scrub_kind)
            scrubbed.update(counts)
            if len(text) < policy.min_chars:
                stats["dropped_short"] += 1
                continue
            for mask in MASKS:
                if len(examples[mask]) < 2 and mask in text:
                    context = _context(text, mask)
                    if context:
                        examples[mask].append(context)
            sig = signature(text)
            exact.append(exact_key(text))
            has_sig.append(sig is not None)
            sigs.append(sig if sig is not None else np.zeros(N_PERM, dtype=np.uint32))
            doc_id = f"{spec.name}#{doc.get('_path', index)}"
            record = {"id": doc_id, "source": spec.source, "license": lic.spdx, "license_original": lic.original[:120],
                      "share_alike": lic.share_alike, "bundle": spec.bundle, "text": text}
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
            stats["kept_before_dedup"] += 1
            stats["chars_kept_before_dedup"] += len(text)
            licenses[lic.spdx] += 1
    np.savez(inter_dir / (spec.name + ".npz"), exact=np.array(exact, dtype=np.uint64), sigs=np.array(sigs, dtype=np.uint32).reshape(-1, N_PERM), has_sig=np.array(has_sig, dtype=bool))
    return {"name": spec.name, "source": spec.source, "bundle": spec.bundle, "stats": dict(stats), "scrubbed": dict(scrubbed), "licenses_kept": dict(licenses),
            "dropped_license_values": dict(dropped_licenses.most_common(8)), "examples_after_masking": {k: v for k, v in examples.items() if v},
            "seconds": round(time.time() - started, 1)}


# ---- Pass B and C ------------------------------------------------------------------------------------------


def run_pipeline(inputs: list[InputFile], out_dir: Path, workers: int = 4, limit: int | None = None, log=print) -> dict:
    started = time.time()
    inter_dir, clean_dir = out_dir / "intermediate", out_dir / "clean"
    log(f"pass A: cleaning {len(inputs)} inputs with {workers} workers")
    if workers <= 1:
        results = [process_file(spec, inter_dir, limit) for spec in inputs]
    else:
        with ProcessPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(process_file, spec, inter_dir, limit) for spec in inputs]
            results = []
            for spec, future in zip(inputs, futures):
                results.append(future.result())
                log(f"  done {spec.name}: kept {results[-1]['stats'].get('kept_before_dedup', 0)} of {results[-1]['stats'].get('read', 0)} in {results[-1]['seconds']}s")

    log("pass B: finding duplicates across all sources")
    parts = [np.load(inter_dir / (spec.name + ".npz")) for spec in inputs]
    exact = np.concatenate([p["exact"] for p in parts]) if parts else np.zeros(0, dtype=np.uint64)
    sigs = np.concatenate([p["sigs"] for p in parts]) if parts else np.zeros((0, N_PERM), dtype=np.uint32)
    has_sig = np.concatenate([p["has_sig"] for p in parts]) if parts else np.zeros(0, dtype=bool)
    counts = [len(p["exact"]) for p in parts]
    file_of = np.repeat(np.arange(len(inputs)), counts)
    priority = np.array([PRIORITY[spec.source.split(":")[0]] for spec in inputs], dtype=np.int64)
    rank = priority[file_of] * 10**10 + np.arange(len(exact), dtype=np.int64)
    result: DuplicateResult = find_duplicates(exact, sigs, has_sig, rank)
    offsets = np.concatenate([[0], np.cumsum(counts)])

    log("pass C: writing cleaned shards")
    per_source: dict[str, dict] = {}
    for position, (spec, res) in enumerate(zip(inputs, results)):
        verdict = result.verdict[offsets[position] : offsets[position + 1]]
        kept_instead = result.kept_instead[offsets[position] : offsets[position + 1]]
        source = spec.source.split(":")[0] if not spec.source.startswith("docs:") else "docs"
        entry = per_source.setdefault(source, {"stats": Counter(), "scrubbed": Counter(), "licenses_kept": Counter(), "dropped_license_values": Counter(), "examples": {}, "bundle": spec.bundle, "inputs": 0, "seconds": 0.0})
        entry["inputs"] += 1
        entry["seconds"] += res["seconds"]
        entry["stats"].update(res["stats"])
        entry["scrubbed"].update(res["scrubbed"])
        entry["licenses_kept"].update(res["licenses_kept"])
        entry["dropped_license_values"].update(res["dropped_license_values"])
        for mask, contexts in res["examples_after_masking"].items():
            entry["examples"].setdefault(mask, [])
            entry["examples"][mask] += contexts[: max(0, 2 - len(entry["examples"][mask]))]
        entry["stats"]["dropped_exact_duplicate"] += int((verdict == 1).sum())
        entry["stats"]["dropped_near_duplicate"] += int((verdict == 2).sum())
        other = kept_instead[(verdict > 0) & (kept_instead >= 0)]
        entry["stats"]["duplicate_of_another_source"] += int((file_of[other] != position).sum()) if len(other) else 0

        target_dir = clean_dir / _safe(source)
        target_dir.mkdir(parents=True, exist_ok=True)
        index = 0
        with gzip.open(inter_dir / (spec.name + ".jsonl.gz"), "rt", encoding="utf-8") as src, gzip.open(target_dir / (spec.name + ".jsonl.gz"), "wt", encoding="utf-8", compresslevel=3) as dst:
            for line in src:
                if verdict[index] == 0:
                    record = json.loads(line)
                    digest = hashlib.blake2b(record["id"].encode(), digest_size=4).digest()
                    record["split"] = "validation" if int.from_bytes(digest, "big") % 100 == 0 else "train"
                    dst.write(json.dumps(record, ensure_ascii=False) + "\n")
                    entry["stats"]["kept"] += 1
                    entry["stats"]["chars_kept"] += len(record["text"])
                    entry["stats"][f"kept_{record['split']}"] += 1
                    if record["share_alike"]:
                        entry["stats"]["kept_share_alike"] += 1
                        entry["stats"]["chars_kept_share_alike"] += len(record["text"])
                index += 1

    totals: Counter[str] = Counter()
    scrub_totals: Counter[str] = Counter()
    for entry in per_source.values():
        totals.update(entry["stats"])
        scrub_totals.update(entry["scrubbed"])
    report = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "seconds": round(time.time() - started, 1),
        "settings": {"limit_docs_per_file": limit, "minhash": {"permutations": N_PERM, "agreement": 0.8}, "validation_percent": 1},
        "totals": dict(totals),
        "scrubbed_totals": dict(scrub_totals),
        "per_source": {name: {**{k: (dict(v) if isinstance(v, Counter) else v) for k, v in e.items()}} for name, e in sorted(per_source.items())},
    }
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--limit", type=int, default=None, help="read at most N documents per file (for a quick trial)")
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    report = run_pipeline(build_inputs(), args.out, args.workers, args.limit, log=lambda m: print(m, flush=True))
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    t = report["totals"]
    print(f"read {t.get('read', 0)} documents, kept {t.get('kept', 0)} ({t.get('chars_kept', 0) / 1e9:.2f} G characters) in {report['seconds']}s; report: {args.report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
