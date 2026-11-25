"""
Tool-call formatting SFT rows (kind "toolcall_sft"), built from the hand-labelled evaluation DEV items only. No model is called.

The stored harness records keep tool names and short summaries but never arguments, so real tool-call formatting data does not exist yet. This script
is the honest stand-in: the assistant turn is a well-formed `decision_evaluate` call (the nested schema of the real OpenClaw tool, exactly the one
scripts/live/model_eval.py measures), written from a template, then checked against that schema with jsonschema. It teaches FORMAT, not judgement.
These rows are template-synthetic (origin "synthetic-template"), not logs of any model.

  python scripts/rlvr/build_toolcall_sft.py --out DIR [--salt S] [--dev 0.2] [--include-extra]

Held-out evaluation items are never read as training data (only split == "dev"); the dataset is checked with
`python scripts/live/model_eval_extend.py leak-check DIR` afterwards. Output: DIR/toolcall_sft.train.jsonl and toolcall_sft.dev.jsonl.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "live"))
sys.path.insert(0, os.path.join(HERE, "..", ".."))
import model_eval_items as M  # noqa: E402

SCHEMA = "rlvr-export/1"
SYSTEM = "You are the routing brain of a coding harness. You never answer the user yourself: you call the decision_evaluate tool."
CRITERIA = {
    "easy": "A small, local change or a short answer; one file or less.",
    "medium": "A normal task touching a few files or needing some investigation.",
    "hard": "A large, cross-cutting or risky change that needs planning.",
    "none": "Not a coding task, or too unclear to rate.",
}


def user_turn(request: str) -> str:
    # same wording as scripts/live/model_eval.py tool_prompt
    return ("Call decision_evaluate to find out how hard this request is.\nUse state = the request text (a plain string, legacy format, no contractVersion) and ONE choice question with id \"level\" "
            "whose criteria are exactly these labels, each with a short description: easy, medium, hard, none.\n\nRequest: " + request)


def make_arguments(request: str) -> dict:
    return {"state": request, "questions": {"level": {"type": "choice", "instructions": "Rate how hard the request is.", "criteria": dict(CRITERIA)}}}


def schema_validator():
    try:
        import jsonschema
        import model_eval  # the real schema mirror; imports psutil/jsonschema and the vci_brain worker (no model is started)
        return lambda args: jsonschema.validate(args, model_eval.DECISION_INPUT_SCHEMA)
    except ImportError as e:  # pragma: no cover
        raise SystemExit("jsonschema/psutil missing (%s): rows must be validated against the real tool schema, refusing to write unchecked rows" % e)


def bucket(salt: str, key: str) -> float:
    return int(hashlib.sha256((salt + "|" + key).encode()).hexdigest()[:8], 16) / 2**32


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", required=True)
    ap.add_argument("--salt", default="rlvr-export-v1")
    ap.add_argument("--dev", type=float, default=0.2)
    ap.add_argument("--include-extra", action="store_true")
    a = ap.parse_args()
    validate = schema_validator()
    items = [i for i in M.load_items(a.include_extra) if i["split"] == "dev"]
    os.makedirs(a.out, exist_ok=True)
    rows: dict[str, list[dict]] = {"train": [], "dev": []}
    seen = set()
    for it in sorted(items, key=lambda x: x["id"]):
        key = M.normalise(it["request"])
        if key in seen:
            continue
        seen.add(key)
        args = make_arguments(it["request"])
        validate(args)
        split = "dev" if bucket(a.salt, it["id"]) < a.dev else "train"
        rows[split].append({
            "schema": SCHEMA, "kind": "toolcall_sft", "id": hashlib.sha256(("tc|" + it["id"]).encode()).hexdigest()[:16], "split": split, "group": hashlib.sha256(("eval|" + it["id"]).encode()).hexdigest()[:16],
            "source": "eval_dev_template", "origin": "synthetic-template", "request": it["request"],
            "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user_turn(it["request"])},
                         {"role": "assistant", "content": None, "tool_calls": [{"type": "function", "function": {"name": "decision_evaluate", "arguments": json.dumps(args, ensure_ascii=False)}}]}],
        })
    for split, rs in rows.items():
        path = os.path.join(a.out, "toolcall_sft.%s.jsonl" % split)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            for r in rs:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        print("wrote %d rows to %s" % (len(rs), path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
