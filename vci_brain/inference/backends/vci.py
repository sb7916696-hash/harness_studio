"""
`vci` backend: this project's OWN trained checkpoint (vci_brain.model.serialization.load_checkpoint), grammar-constrained decoding
(vci_brain.inference.constrained.ConstrainedDecoder) over prompts built by vci_brain.scenario.render.to_ids.

No pretrained weights are involved here. Format check: the reply grammar and prompt format are `render.FORMAT_VERSION`. A checkpoint that
records a different `format_version` in its metadata.json, or none at all (checkpoints trained before the `time` field existed), is
reported in `info.notes` and on stderr. Constrained decoding still writes a grammatical reply, so such a model shows up as WRONG answers,
not as invalid ones; start the worker with `--unconstrained` to see it as `invalid_reply` instead.
"""
from __future__ import annotations

import json
from pathlib import Path

import torch

from vci_brain.inference.backends.base import Backend, BackendError, scenario_of
from vci_brain.inference.constrained import ConstrainedDecoder
from vci_brain.model.serialization import load_checkpoint
from vci_brain.scenario.render import FORMAT_VERSION, to_ids
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.train import TOKENIZER

DEFAULT_MODEL = "vci_brain/artifacts/runs/kaggle-c/runs/vci-s-ctl/best"


class VciBackend(Backend):
    name = "vci"
    license = "project-owned (trained from random initialisation)"

    def __init__(self, model: str | None, threads: int = 4, unconstrained: bool = False) -> None:
        super().__init__()
        torch.set_num_threads(threads)
        path = Path(model or DEFAULT_MODEL)
        self.model_id = str(path)
        self.tok = VCITokenizer(TOKENIZER)
        self.model = load_checkpoint(path).eval()
        self.parameters = self.model.num_parameters()
        self.decoder = ConstrainedDecoder(self.model, self.tok)
        self.unconstrained = unconstrained
        meta = json.loads((path / "metadata.json").read_text(encoding="utf-8"))
        if meta.get("tokenizer_sha256") not in (None, self.tok.sha256):
            raise ValueError("checkpoint was trained with a different tokenizer than the one in vci_brain/tokenizer")
        fmt = meta.get("format_version")
        if fmt != FORMAT_VERSION:
            self.notes.append(f"checkpoint format_version is {fmt!r}, the worker speaks {FORMAT_VERSION!r}: this checkpoint was probably trained for the old reply "
                              "format (route reply without `time`); expect wrong or invalid replies until a model trained for the current format is used")
        if unconstrained:
            self.notes.append("unconstrained decoding: replies that break the grammar are reported as invalid_reply")
        self.mark_loaded()

    @torch.no_grad()
    def decide(self, task: str, payload: dict) -> dict:
        scn = scenario_of(task, payload)
        ids, _ = to_ids(self.tok, scn, with_reply=False)
        if len(ids) > self.model.cfg.max_seq_len - 8:
            raise BackendError("bad_request", f"prompt is {len(ids)} tokens, the model reads at most {self.model.cfg.max_seq_len}")
        n = len(payload.get("candidates") or []) or 8
        if self.unconstrained:
            out = self.model.generate_greedy(torch.tensor([ids]), 200, eos_id=self.tok.ids["<|end|>"])[0].tolist()[len(ids):]
            if out and out[-1] == self.tok.ids["<|end|>"]:
                out = out[:-1]
            text = self.tok.decode(out)
        else:
            text = self.decoder.decode(ids, task, n, 200)
        try:
            reply = json.loads(text)
        except ValueError:
            raise BackendError("invalid_reply", f"the model wrote text that is not JSON: {text[:120]!r}") from None
        return reply
