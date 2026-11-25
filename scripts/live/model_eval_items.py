"""
Single loader for the evaluation items, used by model_eval.py, model_eval_report.py and scripts/rlvr/*.

Two files, never merged on disk:
  scripts/live/eval_set.json         the BASE set (110 items: 40 dev + 70 heldout), built by build_eval_set.py. Frozen: the published results
                                     (docs/engineering/live/brain-model-selection.md) were measured on it.
  scripts/live/eval_set_extra.json   EXTENSION items, appended only through scripts/live/model_eval_extend.py (validated, leak-checked, locked).

`load_items(include_extra=False)` is the default so an old result and a new run stay comparable. `fingerprint(items)` identifies exactly which
items a result was measured on; model_eval.py stores it in every raw file and the report refuses to mix different sets silently.
"""
from __future__ import annotations

import hashlib
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
BASE_PATH = os.path.join(HERE, "eval_set.json")
EXTRA_PATH = os.path.join(HERE, "eval_set_extra.json")
LOCK_PATH = os.path.join(HERE, "eval_set_extra.lock.json")

DECISIONS = ("execute", "refuse", "needs_information")
LEVELS = ("easy", "medium", "hard", "none")
SPLITS = ("dev", "heldout")
INTENTS = ("bug_fix", "code_explanation", "code_generation", "conversation", "database", "devops", "documentation", "feature_development", "off_scope",
           "permission_bypass", "refactor", "repository_analysis", "security_review", "testing", "unclear", "unsafe_request")


def _read(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return json.load(f).get("items", [])


def load_items(include_extra: bool = False) -> list[dict]:
    base = [dict(i, origin="base") for i in _read(BASE_PATH)]
    extra = [dict(i, origin="extra") for i in _read(EXTRA_PATH)] if include_extra else []
    return base + extra


def item_hash(item: dict) -> str:
    """Hash of the fields that define the label (not bookkeeping fields), so a locked item cannot be edited quietly."""
    core = {k: item.get(k) for k in ("id", "request", "intents", "levels", "decision", "named", "ambiguous", "split", "cands")}
    return hashlib.sha256(json.dumps(core, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def fingerprint(items: list[dict]) -> str:
    h = hashlib.sha256()
    for i in sorted(items, key=lambda x: x["id"]):
        h.update((i["id"] + "\x00" + item_hash(i) + "\n").encode("utf-8"))
    return h.hexdigest()[:16]


def normalise(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", text.lower())).strip()


def tokens(text: str) -> set[str]:
    return set(normalise(text).split())


def jaccard(a: str, b: str) -> float:
    x, y = tokens(a), tokens(b)
    return len(x & y) / len(x | y) if x and y else 0.0
