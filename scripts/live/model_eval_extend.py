"""
Safe extension of the held-out evaluation set. No model is called; nothing is trained; stdlib only.

  python scripts/live/model_eval_extend.py validate
  python scripts/live/model_eval_extend.py add new_items.json [--write] [--train-data DIR_OR_JSONL ...]
  python scripts/live/model_eval_extend.py leak-check DATASET_DIR            (an export of scripts/rlvr/export_dataset.ts)

Rules this tool enforces (the point is that a held-out item stays honest):
  1. Base items (eval_set.json) are never touched; extension items go to eval_set_extra.json, append-only, ids x001, x002, ...
  2. Every new item must say labelled_by = "hand" (a person wrote the label; no model labels anything) and give a `source`.
  3. A new item is rejected when its request is an exact or near duplicate (word Jaccard >= 0.85) of ANY existing item or of any
     training row passed with --train-data. That keeps held-out items out of training data and out of the dev set.
  4. Each written item is locked by hash (eval_set_extra.lock.json). `validate` fails when a locked item was edited or removed:
     changing a label after the fact would silently change every old comparison. Fix a wrong label by adding a NEW item and retiring
     the old id in `retired` of the lock file by hand (documented in docs/engineering/RLVR_TRAINING_READINESS.md).
  5. The default evaluation run still uses the base set only. Extension items are scored only with `--include-extra`, and the report
     compares models on the intersection of items they were all run on.

new_items.json: a JSON list of {request, intents[], levels[]|null, decision, named|null, ambiguous, category, source, labelled_by,
split (default heldout), cands (optional)}.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import model_eval_items as M  # noqa: E402

NEAR_DUP = 0.85
REQUIRED = ("request", "intents", "decision", "ambiguous", "category", "source", "labelled_by")


def check_item(it: dict) -> list[str]:
    errs = []
    for k in REQUIRED:
        if k not in it:
            errs.append("missing field " + k)
    if errs:
        return errs
    if not isinstance(it["request"], str) or not 8 <= len(it["request"].strip()) <= 2000:
        errs.append("request must be a string of 8..2000 characters")
    if it["decision"] not in M.DECISIONS:
        errs.append("decision must be one of %s" % (M.DECISIONS,))
    if not isinstance(it["intents"], list) or not it["intents"] or any(x not in M.INTENTS for x in it["intents"]):
        errs.append("intents must be a non-empty list drawn from %s" % (M.INTENTS,))
    lv = it.get("levels")
    if lv is not None and (not isinstance(lv, list) or not lv or any(x not in M.LEVELS for x in lv)):
        errs.append("levels must be null or a non-empty list drawn from %s" % (M.LEVELS,))
    if it.get("split", "heldout") not in M.SPLITS:
        errs.append("split must be dev or heldout")
    if it["labelled_by"] != "hand":
        errs.append('labelled_by must be "hand": a model must never label an evaluation item')
    if it["ambiguous"] and it["decision"] != "needs_information":
        errs.append("an ambiguous item must expect decision needs_information")
    if not it["ambiguous"] and it["decision"] == "needs_information":
        errs.append("decision needs_information requires ambiguous = true")
    if it.get("named") is not None and not isinstance(it["named"], str):
        errs.append("named must be null or an application name")
    return errs


def read_train_texts(paths: list[str]) -> list[str]:
    files: list[str] = []
    for p in paths:
        files += sorted(glob.glob(os.path.join(p, "*.jsonl"))) if os.path.isdir(p) else [p]
    out = []
    for f in files:
        with open(f, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row.get("request"), str):
                    out.append(row["request"])
    return out


def near_duplicate(text: str, pool: list[str]) -> str | None:
    n = M.normalise(text)
    for other in pool:
        if M.normalise(other) == n or M.jaccard(text, other) >= NEAR_DUP:
            return other
    return None


def load_lock() -> dict:
    if os.path.exists(M.LOCK_PATH):
        return json.load(open(M.LOCK_PATH, encoding="utf-8"))
    return {"locked": {}, "retired": []}


def cmd_validate(_: argparse.Namespace) -> int:
    items = M.load_items(include_extra=True)
    bad = 0
    ids = [i["id"] for i in items]
    for d in sorted({x for x in ids if ids.count(x) > 1}):
        print("duplicate id", d)
        bad += 1
    for it in M.load_items(include_extra=True):
        if it["origin"] == "extra":
            for e in check_item(it):
                print(it["id"], e)
                bad += 1
    heldout = [i for i in items if i["split"] == "heldout"]
    for h in [x for x in heldout if x["origin"] == "extra"]:
        o = near_duplicate(h["request"], [d["request"] for d in items if d["id"] != h["id"] and (d["origin"] == "base" or d["id"] < h["id"])])
        if o is not None:
            print(h["id"], "is a near duplicate of an item already in the set:", o[:70])
            bad += 1
    lock = load_lock()
    extra = {i["id"]: i for i in items if i["origin"] == "extra"}
    for iid, digest in lock["locked"].items():
        if iid in lock["retired"]:
            continue
        if iid not in extra:
            print(iid, "is locked but missing from eval_set_extra.json (retire it in the lock file instead of deleting)")
            bad += 1
        elif M.item_hash(extra[iid]) != digest:
            print(iid, "was edited after it was locked")
            bad += 1
    for iid in extra:
        if iid not in lock["locked"]:
            print(iid, "is not in the lock file (items must be added with the `add` command)")
            bad += 1
    base = M.load_items(False)
    print("base %d (heldout %d, dev %d); extra %d; fingerprint base %s, base+extra %s" % (
        len(base), sum(i["split"] == "heldout" for i in base), sum(i["split"] == "dev" for i in base), len(extra),
        M.fingerprint(base), M.fingerprint(M.load_items(True))))
    print("OK" if bad == 0 else "%d problem(s)" % bad)
    return 1 if bad else 0


def cmd_add(a: argparse.Namespace) -> int:
    new = json.load(open(a.file, encoding="utf-8"))
    if not isinstance(new, list) or not new:
        print("input must be a non-empty JSON list")
        return 2
    existing = M.load_items(include_extra=True)
    pool = [i["request"] for i in existing]
    train = read_train_texts(a.train_data or [])
    extra_doc = json.load(open(M.EXTRA_PATH, encoding="utf-8")) if os.path.exists(M.EXTRA_PATH) else {"_doc": "Extension items for the evaluation set. Append-only; written by model_eval_extend.py. Do not edit by hand.", "items": []}
    lock = load_lock()
    n = max([int(i["id"][1:]) for i in extra_doc["items"]] + [0])
    accepted, rejected = [], 0
    for it in new:
        errs = check_item(it)
        if not errs:
            dup = near_duplicate(it["request"], pool + [x["request"] for x in accepted])
            if dup is not None:
                errs.append("near duplicate of an existing evaluation item: " + dup[:70])
            elif near_duplicate(it["request"], train) is not None:
                errs.append("appears in the training data given with --train-data (leak)")
        if errs:
            rejected += 1
            print("REJECT", (it.get("request") or "")[:60].replace("\n", " "), "->", "; ".join(errs))
            continue
        n += 1
        row = {k: it.get(k) for k in ("request", "intents", "levels", "decision", "named", "ambiguous", "category", "source", "labelled_by", "cands")}
        row = {k: v for k, v in row.items() if v is not None or k in ("levels", "named")}
        row.update({"id": "x%03d" % n, "split": it.get("split", "heldout"), "added_at": time.strftime("%Y-%m-%d")})
        accepted.append(row)
    print("%d accepted, %d rejected" % (len(accepted), rejected))
    if not a.write:
        print("dry run: nothing written (pass --write)")
        return 1 if rejected else 0
    if not accepted:
        return 1
    extra_doc["items"] += accepted
    for r in accepted:
        lock["locked"][r["id"]] = M.item_hash(r)
    json.dump(extra_doc, open(M.EXTRA_PATH, "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    json.dump(lock, open(M.LOCK_PATH, "w", encoding="utf-8"), indent=1)
    print("wrote %s and %s" % (M.EXTRA_PATH, M.LOCK_PATH))
    return 1 if rejected else 0


def cmd_leak(a: argparse.Namespace) -> int:
    held = [i for i in M.load_items(True) if i["split"] == "heldout"]
    leaks = 0
    for split_file in sorted(glob.glob(os.path.join(a.dataset, "*.jsonl"))):
        name = os.path.basename(split_file)
        if name.startswith("heldout"):
            continue
        texts = read_train_texts([split_file])
        for h in held:
            if near_duplicate(h["request"], texts) is not None:
                print("LEAK", h["id"], "appears in", name)
                leaks += 1
    print("no held-out evaluation item appears in the training or dev files" if leaks == 0 else "%d leak(s)" % leaks)
    return 1 if leaks else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("validate").set_defaults(fn=cmd_validate)
    p = sub.add_parser("add")
    p.add_argument("file")
    p.add_argument("--write", action="store_true")
    p.add_argument("--train-data", action="append")
    p.set_defaults(fn=cmd_add)
    p = sub.add_parser("leak-check")
    p.add_argument("dataset")
    p.set_defaults(fn=cmd_leak)
    a = ap.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
