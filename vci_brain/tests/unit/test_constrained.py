"""Constrained decoding: whatever the model is (here an untrained one), its reply is well-formed, legal and offered-candidates-only."""
import json
from pathlib import Path

import pytest
import regex
import torch

from vci_brain.config import PRESETS
from vci_brain.evaluation.evaluate import decode_reply
from vci_brain.inference.constrained import reply_pattern
from vci_brain.integration.resolve import model_reply, resolve, validate_reply
from vci_brain.integration.schemas import validate_output
from vci_brain.model import VCITransformer
from vci_brain.scenario.build_dataset import generate_split
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.train import TOKENIZER


@pytest.fixture(scope="module")
def tok():
    if not (Path(TOKENIZER) / "tokenizer_meta.json").exists():
        pytest.skip("BLOCKED BY ARTIFACT: tokenizer v0 (vci_brain/tokenizer/vocabulary/v0) is a trained artifact that was lost and cannot be fabricated; the custom tokenizer/model pipeline is superseded by BotPsy-0.8B")
    return VCITokenizer(TOKENIZER)


def test_every_gold_reply_matches_its_grammar():
    for s in generate_split("test", 400, 5):
        assert regex.fullmatch(reply_pattern(s["task"], len(s["input"].get("candidates") or [])), json.dumps(model_reply(s), separators=(",", ":"))), s["id"]


def test_an_untrained_model_still_writes_only_valid_replies(tok):
    torch.manual_seed(0)
    model = VCITransformer(PRESETS["vci-xs"].with_changes(vocab_size=tok.vocab_size), seed=3)
    model.eval()
    scenarios = generate_split("test", 60, 11)
    for s in scenarios:
        text = decode_reply(model, tok, s, max_new=500)  # an untrained model can run a file name on for many tokens
        reply = json.loads(text)
        assert validate_reply(s["task"], reply, s["input"].get("candidates")) == [], (s["task"], text)
        if s["task"] != "brief":  # brief lists may repeat an entry under a regular grammar; the validator is the guard for that
            assert validate_output(s["task"], resolve(s["task"], reply, s["input"]), s["input"].get("candidates")) == [], (s["task"], text)
