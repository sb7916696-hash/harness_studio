"""
Trains a tokenizer from the CLEANED corpus (train split only; the validation split is kept for evaluation).

Both algorithms use the same byte-level pieces, so a comparison is a comparison of the algorithm and
neither can ever produce an unknown token: any text, in any language or encoding, becomes bytes.

    python -m vci_brain.tokenizer.train_tokenizer --algorithm bpe --vocab-size 16384 --out vci_brain/tokenizer/vocabulary/v0
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import platform
import random
import sys
import time
from pathlib import Path

import tokenizers
from tokenizers import Tokenizer, decoders, models, pre_tokenizers, trainers

from vci_brain.tokenizer.protocol_seed import build_seed
from vci_brain.tokenizer.tokenizer_config import SPECIAL_TOKENS, UNK, TokenizerConfig

ROOT = Path(__file__).resolve().parents[2]
CLEAN_DIR = ROOT / "vci_brain" / "artifacts" / "data" / "clean" / "clean"
CLEAN_REPORT = ROOT / "vci_brain" / "data" / "reports" / "clean_report.json"

#: Share of the character budget per source (sums to 1). Technical and structured text carries more weight than
#: its share of the corpus because the model's job is reading JSON, command lines and documentation.
#: This mix is a v0 decision; tokenizer evaluation reports compression per category so it can be revisited.
V0_MIX: dict[str, float] = {
    "docs": 0.12, "python_enhancement_proposals": 0.01, "wikipedia": 0.10, "pressbooks": 0.04, "libretexts": 0.04,
    "oercommons": 0.01, "stackexchange": 0.20, "stackv2_edu_markdown": 0.06, "stackv2_edu_python": 0.10,
    "project_gutenberg": 0.04, "github_archive": 0.21, "ubuntu_irc": 0.07,
}
DOC_CAP = 20_000  # characters taken from any one document, so a single book cannot dominate


def _window(text: str, rng: random.Random) -> str:
    """At most DOC_CAP characters, starting at a line boundary at a random place."""
    if len(text) <= DOC_CAP:
        return text
    start = rng.randrange(0, len(text) - DOC_CAP)
    newline = text.find("\n", start, start + 2000)
    if newline >= 0:
        start = newline + 1
    return text[start : start + DOC_CAP]


def sample_corpus(char_budget: int, seed: int = 7, split: str = "train", clean_dir: Path = CLEAN_DIR, report_path: Path = CLEAN_REPORT, include_seed: bool = True) -> tuple[list[str], dict]:
    """A seeded, uniform sample of the cleaned corpus following V0_MIX, plus the protocol seed text."""
    rng = random.Random(seed)
    totals = {name: e["stats"].get("chars_kept", 0) for name, e in json.loads(report_path.read_text(encoding="utf-8"))["per_source"].items()}
    texts: list[str] = []
    used_ids = hashlib.sha256()
    per_source: dict[str, dict] = {}
    for source, share in V0_MIX.items():
        budget = int(char_budget * share)
        total = max(1, totals.get(source, 0))
        shards = sorted((clean_dir / source).glob("*.jsonl.gz"))
        taken = docs = 0
        seen: set[str] = set()
        # Documents are drawn with a probability worked out from the source's UNCAPPED size, but each one is cut to
        # DOC_CAP characters, so one pass falls short for sources of long documents (a book source of 671 books got
        # three of them in the first version). After each round the probability is rescaled by how much a draw
        # really yielded, until the budget is met (at most 6 rounds). Documents already taken are not taken twice.
        probability, yield_ratio = min(1.0, budget / total), 1.0
        for _round in range(6):
            if taken >= budget or not shards:
                break
            round_start = taken
            order = list(shards)
            rng.shuffle(order)
            for shard in order:
                if taken >= budget:
                    break
                with gzip.open(shard, "rt", encoding="utf-8") as handle:
                    for line in handle:
                        if taken >= budget:
                            break
                        if rng.random() > probability:
                            continue
                        record = json.loads(line)
                        if record["split"] != split or record["id"] in seen:
                            continue
                        seen.add(record["id"])
                        text = _window(record["text"], rng)
                        texts.append(text)
                        taken += len(text)
                        docs += 1
                        used_ids.update(record["id"].encode())
            gained = taken - round_start
            if taken >= budget:
                break
            if probability >= 1.0:
                break  # everything available was taken
            yield_ratio = max(1e-4, gained / max(1.0, probability * total)) if gained else yield_ratio * 0.5
            probability = min(1.0, (budget - taken) / (total * yield_ratio))
        per_source[source] = {"budget_chars": budget, "chars": taken, "documents": docs}
    seed_docs = build_seed() if include_seed else []
    texts.extend(seed_docs)
    rng.shuffle(texts)
    manifest = {"seed": seed, "split": split, "char_budget": char_budget, "per_source": per_source, "protocol_seed_documents": len(seed_docs),
                "protocol_seed_chars": sum(len(t) for t in seed_docs), "total_chars": sum(len(t) for t in texts), "documents": len(texts), "document_ids_sha256": used_ids.hexdigest()}
    return texts, manifest


def build_tokenizer(config: TokenizerConfig) -> tuple[Tokenizer, trainers.Trainer]:
    alphabet = pre_tokenizers.ByteLevel.alphabet()
    if config.algorithm == "bpe":
        tokenizer = Tokenizer(models.BPE())
        trainer: trainers.Trainer = trainers.BpeTrainer(vocab_size=config.vocab_size, special_tokens=list(SPECIAL_TOKENS), initial_alphabet=alphabet, min_frequency=config.min_frequency, show_progress=False)
    else:
        tokenizer = Tokenizer(models.Unigram())
        trainer = trainers.UnigramTrainer(vocab_size=config.vocab_size, special_tokens=list(SPECIAL_TOKENS), initial_alphabet=alphabet, unk_token=UNK, shrinking_factor=0.75, max_piece_length=16, n_sub_iterations=2, show_progress=False)
    tokenizer.normalizer = None  # the text was normalised (NFC) by the cleaning; a round trip must be exact
    tokenizer.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False, use_regex=True)
    tokenizer.decoder = decoders.ByteLevel()
    return tokenizer, trainer


def train(config: TokenizerConfig, texts: list[str]) -> tuple[Tokenizer, float]:
    tokenizer, trainer = build_tokenizer(config)
    started = time.time()
    tokenizer.train_from_iterator(texts, trainer=trainer, length=len(texts))
    return tokenizer, time.time() - started


def save_tokenizer(tokenizer: Tokenizer, config: TokenizerConfig, directory: Path, sample_manifest: dict | None = None, seconds: float | None = None) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "tokenizer.json"
    tokenizer.save(str(path))
    meta = {
        **config.to_dict(),
        "tokenizer_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "vocab_size_actual": tokenizer.get_vocab_size(),
        "special_tokens": {token: tokenizer.token_to_id(token) for token in SPECIAL_TOKENS},
        "trained_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "training_seconds": None if seconds is None else round(seconds, 1),
        "library": {"tokenizers": tokenizers.__version__, "python": platform.python_version()},
        "training_sample": sample_manifest,
        "provisional": "v0: trained before the scenario generator exists; no model has been trained on it",
    }
    (directory / "tokenizer_meta.json").write_text(json.dumps(meta, indent=1, ensure_ascii=False), encoding="utf-8")
    return directory


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--algorithm", choices=["bpe", "unigram"], default="bpe")
    parser.add_argument("--vocab-size", type=int, default=16384)
    parser.add_argument("--char-budget", type=int, default=150_000_000)
    parser.add_argument("--version", default="v0")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    config = TokenizerConfig(args.algorithm, args.vocab_size, args.version)
    print(f"sampling {args.char_budget / 1e6:.0f}M characters of the cleaned train split", flush=True)
    texts, manifest = sample_corpus(args.char_budget)
    print(f"{manifest['documents']} documents, {manifest['total_chars'] / 1e6:.1f}M characters; training {config.algorithm} {config.vocab_size}", flush=True)
    tokenizer, seconds = train(config, texts)
    save_tokenizer(tokenizer, config, args.out, manifest, seconds)
    print(f"trained in {seconds:.0f}s; saved to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
