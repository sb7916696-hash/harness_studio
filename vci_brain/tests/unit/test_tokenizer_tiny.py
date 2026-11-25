"""Tiny tokenizer baseline (tiny_bpe.py, train_tiny.py): a CPU-light, dependency-free stand-in for the lost v0. Tiny in-memory corpus, trains in milliseconds."""
from __future__ import annotations

import json

import pytest

from vci_brain.tokenizer.tiny_bpe import BYTE_BASE, FIRST_MERGE, MIN_VOCAB, TinyBPE
from vci_brain.tokenizer.tokenizer_config import SPECIAL_TOKENS
from vci_brain.tokenizer.train_tiny import main as train_main, read_corpus

CORPUS = [
    "Fix the login bug in src/auth/login.ts",
    "Fix the flaky test in tests/queue.test.ts",
    "Add unit tests for the parser module",
    "Refactor the payment service to use async/await",
    '{"intent": "bug_fix", "level": "easy", "app": "claude-code"}',
    '{"intent": "testing", "level": "medium", "app": "codex"}',
] * 20


@pytest.fixture(scope="module")
def tok() -> TinyBPE:
    return TinyBPE.train(CORPUS, 340)


def test_layout_and_size(tok):
    assert MIN_VOCAB == len(SPECIAL_TOKENS) + 256 == FIRST_MERGE
    assert 0 < len(tok.merges) <= 340 - FIRST_MERGE
    assert tok.vocab_size == FIRST_MERGE + len(tok.merges)
    with pytest.raises(ValueError):
        TinyBPE.train(CORPUS, MIN_VOCAB - 1)


def test_round_trip_is_exact_for_any_text(tok):
    for text in ["", "Fix the login bug", "naive café — 日本語 🚀", "tabs\tand\nnewlines  and  spaces ", "<|decision|> {\"app\": \"codex\"}", "\x00\x01 control"]:
        assert tok.decode(tok.encode(text)) == text


def test_merges_compress_in_domain_text(tok):
    text = "Fix the login bug in src/auth/login.ts"
    assert len(tok.encode(text)) < len(text.encode("utf-8")) * 0.6


def test_training_is_deterministic():
    a, b = TinyBPE.train(CORPUS, 340), TinyBPE.train(list(CORPUS), 340)
    assert a.merges == b.merges and a.sha256() == b.sha256()


def test_untrusted_text_cannot_forge_control_tokens(tok):
    ids = tok.encode("<|decision|>")
    assert all(i >= BYTE_BASE for i in ids)            # plain bytes/merges only
    assert tok.encode_special("<|decision|>") == [SPECIAL_TOKENS.index("<|decision|>")]
    assert tok.decode(tok.encode_special("<bos>hi<eos>"), skip_special=False) == "<bos>hi<eos>"


def test_save_and_load(tok, tmp_path):
    tok.save(tmp_path, {"note": "test"})
    again = TinyBPE.load(tmp_path)
    assert again.merges == tok.merges
    meta = json.loads((tmp_path / "tokenizer_meta.json").read_text(encoding="utf-8"))
    assert meta["tokenizer_sha256"] == tok.sha256() and meta["note"] == "test"


def test_cli_pure_backend_reads_jsonl_and_txt(tmp_path):
    (tmp_path / "a.txt").write_text("Fix the login bug.\n\nAdd tests for the parser.\n\n" * 10, encoding="utf-8")
    (tmp_path / "rows.jsonl").write_text(json.dumps({"request": "Fix the login bug", "messages": [{"role": "assistant", "content": '{"app": "codex"}'}]}) + "\n", encoding="utf-8")
    assert len(read_corpus([str(tmp_path / "rows.jsonl")])) == 2
    out = tmp_path / "tok"
    assert train_main(["--out", str(out), "--corpus", str(tmp_path / "a.txt"), "--corpus", str(tmp_path / "rows.jsonl"), "--vocab-size", "320", "--backend", "pure"]) == 0
    assert TinyBPE.load(out).vocab_size >= FIRST_MERGE
    assert train_main(["--out", str(out)]) == 2  # nothing to train on


def test_huggingface_backend_matches_the_special_token_contract(tmp_path):
    pytest.importorskip("tokenizers")
    out = tmp_path / "hf"
    assert train_main(["--out", str(out), "--protocol-seed", "40", "--vocab-size", "400", "--backend", "tokenizers"]) == 0
    from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
    t = VCITokenizer(out)
    assert [t.ids[s] for s in SPECIAL_TOKENS] == list(range(len(SPECIAL_TOKENS)))
    text = "Fix the login bug in src/auth/login.ts, naive café 日本語"
    assert t.decode(t.encode(text)) == text
