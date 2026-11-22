"""
Grammar-constrained greedy decoding.

At every step the model's tokens are tried from most to least likely, and the first one whose text keeps the reply a valid PREFIX of
the reply grammar is taken. The reply is therefore always well-formed JSON of the right shape with every enumerated value legal,
no matter how weak the model is; the model only chooses WHICH legal value. `<|end|>` is allowed only once the reply is complete.

What it does not do: it does not make the model right (a legal value can still be the wrong one), and it does not check the
cross-field rules a grammar cannot state (no duplicate list entries). `validate_reply` / `validate_output` remain the final guard.
"""
from __future__ import annotations

import regex
import torch

from vci_brain.scenario import vocab as V
from vci_brain.integration.schemas import ROUTE_INTENTS


def _alt(values) -> str:
    return "|".join(regex.escape(str(v)) for v in values)


def reply_pattern(task: str, n_candidates: int = 8) -> str:
    """The grammar of a model reply, as a regular expression (compact JSON, keys in schema order)."""
    if task == "route":
        named_digit = "[0-%d]" % max(0, min(n_candidates, 8) - 1)
        return (r'\{"kind":"route","intent":"(?:%s)","level":"(?:%s)","time":"(?:%s)"(?:,"unclear":"(?:ambiguous_request|conflicting_instructions)")?'
                r'(?:,"named":(?:%s|"absent"))?\}') % (_alt(ROUTE_INTENTS), _alt(V.LEVELS), _alt(V.DURATIONS), named_digit)
    if task == "error":
        return r'\{"kind":"error","class":"(?:%s)"\}' % _alt(V.ERROR_CLASSES)
    if task == "brief":
        item = lambda values: r'\[(?:"(?:%s)"(?:,"(?:%s)")*)?\]' % (_alt(values), _alt(values))
        file = r'"[^"\\\n]{1,120}"'
        return (r'\{"kind":"brief","template":"(?:%s)","files":\[(?:%s(?:,%s){0,5})?\],"constraints":%s,"verify":%s\}'
                % (_alt(V.BRIEF_TEMPLATES), file, file, item(V.BRIEF_CONSTRAINTS), item(V.BRIEF_VERIFY)))
    raise ValueError(f"unknown task {task!r}")


class ConstrainedDecoder:
    def __init__(self, model, tok, top_k: int = 64) -> None:
        self.model, self.tok, self.top_k = model, tok, top_k
        self.end_id = tok.ids["<|end|>"]
        specials = set(tok.ids.values())
        # The text of every ordinary token, once. Special tokens never appear inside a reply.
        self.text = [None if i in specials else tok.decode([i]) for i in range(tok.vocab_size)]
        self._patterns: dict[tuple[str, int], "regex.Pattern"] = {}

    def _pattern(self, task: str, n: int):
        key = (task, min(n, 8))
        if key not in self._patterns:
            self._patterns[key] = regex.compile(reply_pattern(task, n))
        return self._patterns[key]

    @torch.no_grad()
    def decode(self, prompt_ids: list[int], task: str, n_candidates: int = 8, max_new: int = 200) -> str:
        pattern = self._pattern(task, n_candidates)
        out = self.model(torch.tensor([prompt_ids]))
        past, written = out.past, ""
        for _ in range(max_new):
            logits = out.logits[0, -1]
            complete = pattern.fullmatch(written) is not None
            chosen = None
            if complete:
                chosen = self.end_id  # nothing more is legal except the end marker
            else:
                for i in torch.topk(logits, self.top_k).indices.tolist():
                    t = self.text[i]
                    if t and pattern.fullmatch(written + t, partial=True) is not None:
                        chosen = i
                        break
                if chosen is None:  # none of the likeliest tokens fit: scan the whole vocabulary, best first
                    for i in torch.argsort(logits, descending=True).tolist():
                        t = self.text[i]
                        if t and pattern.fullmatch(written + t, partial=True) is not None:
                            chosen = i
                            break
            if chosen is None or chosen == self.end_id:
                break
            written += self.text[chosen]
            out = self.model(torch.tensor([[chosen]]), past=past)
            past = out.past
        return written
