"""
Looks at what a model actually writes where it is wrong: categories of invalid output and of wrong fields, with examples.

    python -m vci_brain.evaluation.diagnose --model vci_brain/artifacts/runs/vci-s-a --set test --n 200
"""
from __future__ import annotations

import argparse
import json
import random
from collections import Counter, defaultdict

import torch

from vci_brain.evaluation.evaluate import FIELDS, decode_reply, load_scenarios
from vci_brain.integration.resolve import model_reply, resolve, validate_reply
from vci_brain.integration.schemas import validate_output
from vci_brain.model.serialization import load_checkpoint
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.train import TOKENIZER


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--set", default="test")
    ap.add_argument("--n", type=int, default=200)
    ap.add_argument("--threads", type=int, default=10)
    args = ap.parse_args(argv)
    torch.set_num_threads(args.threads)
    tok, model = VCITokenizer(TOKENIZER), load_checkpoint(args.model)
    scenarios = random.Random(1).sample(load_scenarios(args.set), args.n)
    kinds: Counter = Counter()
    examples: dict[str, list] = defaultdict(list)
    confusion: dict[str, Counter] = defaultdict(Counter)
    for s in scenarios:
        text = decode_reply(model, tok, s)
        try:
            reply = json.loads(text)
            if not isinstance(reply, dict):
                raise ValueError
        except ValueError:
            kind = "not_json_" + ("unfinished" if not text.rstrip().endswith("}") else "malformed")
            kinds[kind] += 1
            examples[kind].append((s["task"], text[:200]))
            continue
        problems = validate_reply(s["task"], reply, s["input"].get("candidates"))
        gold = model_reply(s)
        for p in problems:
            key = "schema:" + " ".join(p.split()[:4])
            kinds[key] += 1
            if len(examples[key]) < 3:
                examples[key].append((s["task"], p[:160], text[:160]))
        for f in FIELDS[s["task"]]:
            if reply.get(f) != gold.get(f):
                confusion[f"{s['task']}.{f}"][(str(gold.get(f)), str(reply.get(f)))] += 1
        if not problems and resolve(s["task"], reply, s["input"]) != s["output"]:
            kinds["valid_reply_wrong_final_decision"] += 1
    print(json.dumps({"set": args.set, "n": args.n, "output_problems": dict(kinds.most_common())}, indent=1))
    for k, v in examples.items():
        print("\n##", k)
        for e in v[:3]:
            print("  ", e)
    for field, c in confusion.items():
        print("\n## wrong", field, sum(c.values()))
        for (gold, got), n in c.most_common(5):
            print(f"   gold={gold:<28} got={got:<28} x{n}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
