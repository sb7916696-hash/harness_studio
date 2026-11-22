"""
Reads the start of partially downloaded .jsonl.gz chunk files and reports their schema, the declared
license values, text length, and a few fields that would reveal ordering. Used to check a source before
committing to a full download (docs/vci-brain/DATA_LICENSES.md section 4).

    python -m vci_brain.data.collection.inspect_sample FILE.gz [FILE.gz ...]
"""
from __future__ import annotations

import collections
import json
import statistics
import sys
import zlib
from pathlib import Path


def read_partial(path: Path) -> list[dict]:
    """Decompresses as much of a possibly truncated gzip file as is present; drops the cut last line."""
    data = zlib.decompressobj(wbits=31).decompress(path.read_bytes())
    lines = data.split(b"\n")
    if data and not data.endswith(b"\n"):
        lines = lines[:-1]  # the final line was cut by the range request
    docs = []
    for line in lines:
        if line.strip():
            try:
                docs.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return docs


def describe(path: Path) -> dict:
    docs = read_partial(path)
    keys = collections.Counter(k for d in docs for k in d)
    meta_keys = collections.Counter(k for d in docs for k in (d.get("metadata") or {}))
    licenses = collections.Counter(str((d.get("metadata") or {}).get("license")) for d in docs)
    lengths = [len(d.get("text", "")) for d in docs]
    hints = {}
    for field in ("source", "site", "repo", "date", "created", "created_at", "year", "channel", "language", "title"):
        values = [str((d.get("metadata") or {}).get(field, d.get(field)))[:40] for d in docs if (d.get("metadata") or {}).get(field, d.get(field)) is not None]
        if values:
            hints[field] = {"distinct": len(set(values)), "first": values[:3], "last": values[-2:]}
    return {
        "file": path.name,
        "documents": len(docs),
        "top_level_keys": dict(keys),
        "metadata_keys": dict(meta_keys),
        "licenses": licenses.most_common(8),
        "chars_median": int(statistics.median(lengths)) if lengths else 0,
        "chars_total": sum(lengths),
        "hints": hints,
        "first_text": (docs[0].get("text", "")[:200].replace("\n", " ") if docs else ""),
    }


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    for name in sys.argv[1:]:
        print(json.dumps(describe(Path(name)), ensure_ascii=False, indent=1))
