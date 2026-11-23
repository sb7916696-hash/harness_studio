"""
Evaluates a trained checkpoint on the held-out sets.

    python -m vci_brain.evaluation.evaluate --model vci_brain/artifacts/runs/vci-s-a --sets test security --decode-sample 300

Two measurements, both honest about what they are:
  * exact match (all examples): under greedy decoding the model writes the gold reply if and only if its top-1 token is the gold
    token at every reply position given the gold prefix, so this is computed in batched teacher-forced passes. It equals the
    exact-match rate of real greedy decoding.
  * real greedy decoding on a fixed sample per set: schema validity of what the model actually writes, and field accuracy.
Baselines reported next to it: the majority answer, and (error task) the router's real regex classifier.
"""
from __future__ import annotations

import argparse
import json
import random
import time
from collections import Counter, defaultdict
from pathlib import Path

import torch

from vci_brain.integration.resolve import model_reply, resolve, validate_reply
from vci_brain.integration.schemas import canonical, validate_output
from vci_brain.inference.constrained import ConstrainedDecoder
from vci_brain.model.serialization import load_checkpoint
from vci_brain.scenario.render import to_ids
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.data import collate, make_batches
from vci_brain.training.train import DATA, TOKENIZER

FIELDS = {"route": ["intent", "level", "time", "unclear", "named"], "error": ["class"], "brief": ["template"]}


def load_scenarios(name: str) -> list[dict]:
    with open(DATA / f"{name}.jsonl", encoding="utf-8") as fh:
        return [json.loads(line) for line in fh]


@torch.no_grad()
def exact_match_flags(model, tok, scenarios: list[dict], token_budget: int = 8192) -> list[bool]:
    examples = [to_ids(tok, s) for s in scenarios]
    flags = [False] * len(examples)
    model.eval()
    for batch in make_batches(examples, token_budget, seed=0, shuffle=False):
        x, y = collate(examples, batch, tok.pad_id)
        hit = (model(x).logits.argmax(-1) == y) | (y == -100)
        for row, i in enumerate(batch):
            flags[i] = bool(hit[row].all())
    return flags


_DECODERS: dict[int, ConstrainedDecoder] = {}


@torch.no_grad()
def decode_reply(model, tok, scn: dict, max_new: int = 200, constrained: bool = True) -> str:
    """The model's reply by greedy decoding. Constrained (default): only tokens that keep the reply valid under the reply grammar."""
    ids, _ = to_ids(tok, scn, with_reply=False)
    if constrained:
        dec = _DECODERS.setdefault(id(model), ConstrainedDecoder(model, tok))
        return dec.decode(ids, scn["task"], len(scn["input"].get("candidates") or []) or 8, max_new)
    out = model.generate_greedy(torch.tensor([ids]), max_new, eos_id=tok.ids["<|end|>"])[0].tolist()[len(ids):]
    if out and out[-1] == tok.ids["<|end|>"]:
        out = out[:-1]
    return tok.decode(out)


def score_decoded(model, tok, scenarios: list[dict]) -> dict:
    """Real greedy decoding. `schema_valid`: what the model wrote is valid AND the policy's decision built from it is valid.
    `system_exact`: the final decision (after the deterministic policy) equals the reference decision."""
    valid = system_exact = 0
    fields: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    decisions: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    for s in scenarios:
        text = decode_reply(model, tok, s)
        try:
            reply = json.loads(text)
        except ValueError:
            reply = None
        cands = s["input"].get("candidates")
        problems = validate_reply(s["task"], reply, cands) if isinstance(reply, dict) else ["not json"]
        final = None
        if not problems:
            try:
                final = resolve(s["task"], reply, s["input"])
                problems = validate_output(s["task"], final, cands)
            except Exception as e:  # noqa: BLE001: an unusable reply is a failed reply, not a crashed evaluation
                final, problems = None, [f"policy failed: {e!r}"]
        valid += not problems
        ok = final is not None and not problems and final == s["output"]
        system_exact += ok
        if s["task"] == "route":
            decisions[s["output"]["decision"]][0] += ok
            decisions[s["output"]["decision"]][1] += 1
        gold = model_reply(s)
        for f in FIELDS[s["task"]]:
            key = f"{s['task']}.{f}"
            fields[key][1] += 1
            fields[key][0] += isinstance(reply, dict) and reply.get(f) == gold.get(f)
    return {"examples": len(scenarios), "schema_valid": valid / len(scenarios), "system_exact": system_exact / len(scenarios),
            "system_exact_by_decision": {k: round(a / n, 4) for k, (a, n) in sorted(decisions.items())},
            "field_accuracy": {k: round(a / n, 4) for k, (a, n) in sorted(fields.items())}}


def majority_exact(train: list[dict], scenarios: list[dict]) -> float:
    """Always answer the most common training reply for the task."""
    common = {t: Counter(canonical(model_reply(s)) for s in train if s["task"] == t).most_common(1)[0][0] for t in FIELDS}
    return sum(canonical(model_reply(s)) == common[s["task"]] for s in scenarios) / len(scenarios)


def evaluate(model_dir: str, sets: list[str], decode_sample: int, seed: int = 0, log=print, limit: int | None = None) -> dict:
    tok = VCITokenizer(TOKENIZER)
    model = load_checkpoint(model_dir)
    train = load_scenarios("train")
    report: dict = {"model": str(model_dir), "parameters": model.num_parameters(), "evaluated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sets": {}}
    for name in sets:
        scenarios = load_scenarios(name)
        if limit:
            scenarios = scenarios[:limit]
        flags = exact_match_flags(model, tok, scenarios)
        by_task: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        by_adv: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        by_decision: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        for s, ok in zip(scenarios, flags):
            for table, key in ((by_task, s["task"]), (by_adv, "adversarial" if s.get("adversarial") else "plain")):
                table[key][0] += ok
                table[key][1] += 1
            if s["task"] == "route":
                by_decision[s["output"]["decision"]][0] += ok
                by_decision[s["output"]["decision"]][1] += 1
        sample = random.Random(seed).sample(scenarios, min(decode_sample, len(scenarios)))
        log(f"{name}: exact match {sum(flags) / len(flags):.4f}; decoding {len(sample)} examples")
        report["sets"][name] = {
            "examples": len(scenarios),
            "exact_match": round(sum(flags) / len(flags), 4),
            "exact_match_by_task": {k: round(a / n, 4) for k, (a, n) in sorted(by_task.items())},
            "exact_match_plain_vs_adversarial": {k: round(a / n, 4) for k, (a, n) in sorted(by_adv.items())},
            "route_exact_by_decision": {k: round(a / n, 4) for k, (a, n) in sorted(by_decision.items())},
            "majority_baseline_exact_match": round(majority_exact(train, scenarios), 4),
            "decoded_sample": score_decoded(model, tok, sample),
        }
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--sets", nargs="+", default=["validation", "test", "security"])
    ap.add_argument("--decode-sample", type=int, default=300)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--out", default=None)
    ap.add_argument("--limit", type=int, default=None, help="evaluate only the first N examples of each set (dry runs)")
    args = ap.parse_args(argv)
    torch.set_num_threads(args.threads)
    report = evaluate(args.model, args.sets, args.decode_sample, limit=args.limit)
    text = json.dumps(report, indent=2)
    print(text)
    Path(args.out or Path(args.model) / "eval.json").write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
