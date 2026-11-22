"""
Tokenizer configuration for VCI BRAIN.

The special tokens come first and keep the SAME ids whatever the vocabulary size or algorithm, so a model,
the training data and the decoding grammar can rely on them:

  ids 0-3    <pad> <bos> <eos> <unk>      (<unk> exists for API completeness; byte-level never emits it)
  ids 4-9    protocol markers of the structured control format (<|system|> ... <|end|>)
  ids 10-14  the placeholders the data cleaning writes in place of personal data and secrets
  ids 15-30  sixteen reserved tokens, so a new marker can be added WITHOUT changing the vocabulary

The tokenizer is versioned with the model: a trained model records the SHA-256 of tokenizer.json, and
loading refuses a mismatch. Changing the tokenizer after training means a new version and retraining.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass

PAD, BOS, EOS, UNK = "<pad>", "<bos>", "<eos>", "<unk>"
PROTOCOL_TOKENS = ("<|system|>", "<|request|>", "<|candidates|>", "<|state|>", "<|decision|>", "<|end|>")
PLACEHOLDER_TOKENS = ("<EMAIL>", "<IP>", "<MAC>", "<SECRET>", "<BLOB>")
RESERVED_TOKENS = tuple(f"<|reserved_{i}|>" for i in range(16))

SPECIAL_TOKENS: tuple[str, ...] = (PAD, BOS, EOS, UNK, *PROTOCOL_TOKENS, *PLACEHOLDER_TOKENS, *RESERVED_TOKENS)

#: Tokens that carry meaning to the model and must never come from untrusted text.
CONTROL_TOKENS: tuple[str, ...] = (PAD, BOS, EOS, UNK, *PROTOCOL_TOKENS, *RESERVED_TOKENS)


@dataclass(frozen=True)
class TokenizerConfig:
    #: "bpe" or "unigram" (both trained over byte-level pieces, so neither can produce an unknown token).
    algorithm: str = "bpe"
    vocab_size: int = 16384
    version: str = "v0"
    #: Training-time only: pieces seen fewer times are not merged (BPE).
    min_frequency: int = 2

    def __post_init__(self) -> None:
        if self.algorithm not in ("bpe", "unigram"):
            raise ValueError(f"unknown algorithm {self.algorithm!r}")
        if self.vocab_size < len(SPECIAL_TOKENS) + 256:
            raise ValueError(f"vocab_size {self.vocab_size} is smaller than the specials plus the 256 byte symbols")

    def to_dict(self) -> dict:
        return asdict(self)
