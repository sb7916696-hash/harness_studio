"""
Characterises what the high-entropy detector flags, by SHAPE and by the word in front of it, never printing a token.

    python -m vci_brain.data.cleaning.probe_entropy github_archive 60000

Classes (first match wins): uuid, hash (hex only), url_part (an http link earlier on the same line), path_like (has / or \\ or .),
words (made of 3+ dictionary-like lowercase runs joined by - or _), camel (CamelCase identifier), encoded (mixed case letters and
digits with no separator: the shape a random credential has), other.
Only counts and the preceding keyword are reported.
"""
from __future__ import annotations

import gzip
import json
import re
import sys
from collections import Counter
from pathlib import Path

from vci_brain.data.cleaning.audit import CLEAN, _CANDIDATE, looks_like_credential

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HEX = re.compile(r"^[0-9a-fA-F]+$")
_WORDS = re.compile(r"^(?:[a-z]{2,}[-_]?){3,}[a-z0-9]*$", re.I)
_CAMEL = re.compile(r"^(?:[A-Z]?[a-z]+[0-9]*){3,}$")
_KEYWORD = re.compile(r"([A-Za-z_][A-Za-z0-9_.\-]{0,30})\s*[:=]\s*[\"']?$")


def classify(token: str, before: str) -> str:
    if _UUID.match(token):
        return "uuid"
    if _HEX.match(token):
        return "hash_hex"
    if "http" in before[-200:].rsplit("\n", 1)[-1]:
        return "url_part"
    if re.search(r"[/\\.]", token):
        return "path_like"
    if _WORDS.match(token):
        return "words_joined"
    if _CAMEL.match(token):
        return "camelcase"
    if re.search(r"[a-z]", token) and re.search(r"[A-Z]", token) and re.search(r"\d", token) and not re.search(r"[-_]", token):
        return "encoded_mixed"
    return "other"


def main() -> int:
    source, limit = sys.argv[1], int(sys.argv[2])
    classes: Counter[str] = Counter()
    keywords: Counter[str] = Counter()
    lengths: dict[str, list[int]] = {}
    docs = 0
    for shard in sorted((CLEAN / source).glob("*.jsonl.gz")):
        for line in gzip.open(shard, "rt", encoding="utf-8"):
            text = json.loads(line)["text"]
            for match in _CANDIDATE.finditer(text):
                token = match.group(0)
                if not looks_like_credential(token):
                    continue
                before = text[max(0, match.start() - 220) : match.start()]
                cls = classify(token, before)
                classes[cls] += 1
                lengths.setdefault(cls, []).append(len(token))
                if cls in ("encoded_mixed", "other"):
                    k = _KEYWORD.search(before)
                    keywords[k.group(1).lower() if k else "(no key name before it)"] += 1
            docs += 1
            if docs >= limit:
                break
        if docs >= limit:
            break
    total = sum(classes.values()) or 1
    print(f"{source}: {docs} documents, {total} flagged tokens")
    for cls, n in classes.most_common():
        ls = sorted(lengths[cls])
        print(f"  {cls:14} {n:7} ({100 * n / total:4.1f}%)  length p50 {ls[len(ls) // 2]}, max {ls[-1]}")
    print("  key names before the 'encoded_mixed' and 'other' tokens (top 12):")
    for k, n in keywords.most_common(12):
        print(f"    {k:40} {n}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
