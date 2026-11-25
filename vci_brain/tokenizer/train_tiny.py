"""
Trains a SMALL tokenizer from a few local text files, on CPU, in seconds. The runnable baseline of docs/engineering/RLVR_TOKENIZER_PLAN.md.
No download, no big corpus: inputs are files you name. Not the lost v0 (that needs the cleaned 100M-character corpus, which is gone).

  python -m vci_brain.tokenizer.train_tiny --out DIR [--corpus FILE ...] [--protocol-seed 300] [--vocab-size 512] [--backend auto|tokenizers|pure]

--corpus takes .txt (one document per blank-line-separated chunk) or .jsonl (the `request` field of each row plus the content of every chat
message; this is how a dataset from scripts/rlvr/export_dataset.ts becomes tokenizer text). --protocol-seed N adds N synthetic control-format
snippets built from the real catalog identifiers (protocol_seed.py; no user data). Backend `tokenizers` (Hugging Face, byte-level BPE, the same
settings as train_tokenizer.py) is used when installed, else the pure-Python TinyBPE.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from vci_brain.tokenizer.tiny_bpe import TinyBPE
from vci_brain.tokenizer.tokenizer_config import SPECIAL_TOKENS


def read_corpus(paths: list[str]) -> list[str]:
    texts: list[str] = []
    for p in paths:
        raw = Path(p).read_text(encoding="utf-8")
        if p.endswith(".jsonl"):
            for line in raw.splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                if isinstance(row.get("request"), str):
                    texts.append(row["request"])
                for m in row.get("messages") or []:
                    if isinstance(m.get("content"), str):
                        texts.append(m["content"])
        else:
            texts += [chunk for chunk in raw.split("\n\n") if chunk.strip()]
    return texts


def train(texts: list[str], vocab_size: int, backend: str = "auto"):
    """Returns (tokenizer, backend_name, seconds). backend: auto (tokenizers if importable), tokenizers, pure."""
    started = time.time()
    if backend in ("auto", "tokenizers"):
        try:
            from vci_brain.tokenizer.tokenizer_config import TokenizerConfig
            from vci_brain.tokenizer.train_tokenizer import train as hf_train

            tok, _ = hf_train(TokenizerConfig("bpe", vocab_size, "v0-tiny", min_frequency=2), texts)
            return tok, "tokenizers", time.time() - started
        except ImportError:
            if backend == "tokenizers":
                raise
    return TinyBPE.train(texts, vocab_size), "pure-python", time.time() - started


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--corpus", action="append", default=[])
    ap.add_argument("--protocol-seed", type=int, default=0)
    ap.add_argument("--vocab-size", type=int, default=512)
    ap.add_argument("--backend", choices=["auto", "tokenizers", "pure"], default="auto")
    a = ap.parse_args(argv)
    texts = read_corpus(a.corpus)
    if a.protocol_seed > 0:
        from vci_brain.tokenizer.protocol_seed import build_seed
        texts += build_seed(a.protocol_seed)
    if not texts:
        print("no corpus: pass --corpus FILE and/or --protocol-seed N", file=sys.stderr)
        return 2
    tok, backend, seconds = train(texts, a.vocab_size, a.backend)
    meta = {"version": "v0-tiny", "algorithm": "bpe", "vocab_size": a.vocab_size, "special_tokens": len(SPECIAL_TOKENS), "documents": len(texts),
            "chars": sum(len(t) for t in texts), "training_seconds": round(seconds, 2),
            "provisional": "tiny baseline, NOT the lost v0 (8,192 tokens); never use for a real model"}
    if backend == "tokenizers":
        from vci_brain.tokenizer.tokenizer_config import TokenizerConfig
        from vci_brain.tokenizer.train_tokenizer import save_tokenizer
        save_tokenizer(tok, TokenizerConfig("bpe", a.vocab_size, "v0-tiny", min_frequency=2), a.out, {"documents": len(texts), "chars": meta["chars"]}, seconds)
        size = tok.get_vocab_size()
    else:
        tok.save(a.out, meta)
        size = tok.vocab_size
    print("trained %s tokenizer: %d tokens, %d documents, %.2fs -> %s" % (backend, size, len(texts), seconds, a.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
