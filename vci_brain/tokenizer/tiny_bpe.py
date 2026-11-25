"""
Minimal byte-level BPE in pure Python (standard library only): the CPU-light, dependency-free baseline of the tokenizer v0 rebuild plan
(docs/engineering/RLVR_TOKENIZER_PLAN.md). It is NOT the lost v0 artifact (8,192 tokens, 101.7M characters); it is a tiny, readable reference
that trains in milliseconds on a small corpus and proves the contract the real tokenizer must keep:

  * ids 0..30 are the fixed special tokens of tokenizer_config.SPECIAL_TOKENS, ids 31..286 are the 256 byte values, merges start at 287;
  * byte level: any text (any language, any bytes) encodes and decodes EXACTLY; <unk> is never produced;
  * deterministic: same corpus and settings give the same merges (ties break on count, then on the smaller pair);
  * `encode` treats special-token text as ordinary text (the safe, "untrusted" behaviour); only `encode_special` maps it to the control id.

Cost is O(vocab_growth * corpus words) per training run: fine for kilobytes to a few megabytes, wrong for the real corpus (use the `tokenizers`
trainer in train_tokenizer.py / train_tiny.py for that).
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from pathlib import Path

from vci_brain.tokenizer.tokenizer_config import SPECIAL_TOKENS

N_SPECIAL = len(SPECIAL_TOKENS)  # 31
BYTE_BASE = N_SPECIAL            # id of byte 0
FIRST_MERGE = BYTE_BASE + 256    # 287
MIN_VOCAB = FIRST_MERGE

# GPT-2 style pre-split: words keep their leading space, punctuation runs and whitespace runs stand alone.
_PRE = re.compile(r"\s?\w+|\s?[^\w\s]+|\s+", re.UNICODE)


def pretokenize(text: str) -> list[bytes]:
    return [m.group(0).encode("utf-8") for m in _PRE.finditer(text)]


class TinyBPE:
    def __init__(self, merges: list[tuple[int, int]]) -> None:
        self.merges = [tuple(m) for m in merges]
        self.rank = {m: i for i, m in enumerate(self.merges)}
        self.pieces: list[bytes] = [b""] * N_SPECIAL + [bytes([b]) for b in range(256)]
        for a, b in self.merges:
            self.pieces.append(self.pieces[a] + self.pieces[b])
        self._cache: dict[bytes, list[int]] = {}

    @property
    def vocab_size(self) -> int:
        return FIRST_MERGE + len(self.merges)

    @classmethod
    def train(cls, texts: list[str], vocab_size: int, min_frequency: int = 2) -> "TinyBPE":
        if vocab_size < MIN_VOCAB:
            raise ValueError("vocab_size %d is smaller than the specials plus the 256 byte symbols (%d)" % (vocab_size, MIN_VOCAB))
        words: Counter = Counter()
        for t in texts:
            for w in pretokenize(t):
                words[tuple(BYTE_BASE + b for b in w)] += 1
        merges: list[tuple[int, int]] = []
        while FIRST_MERGE + len(merges) < vocab_size:
            pairs: Counter = Counter()
            for w, n in words.items():
                for p in zip(w, w[1:]):
                    pairs[p] += n
            if not pairs:
                break
            best, count = min(pairs.items(), key=lambda kv: (-kv[1], kv[0]))
            if count < min_frequency:
                break
            new_id = FIRST_MERGE + len(merges)
            merges.append(best)
            merged: Counter = Counter()
            for w, n in words.items():
                out: list[int] = []
                i = 0
                while i < len(w):
                    if i + 1 < len(w) and (w[i], w[i + 1]) == best:
                        out.append(new_id)
                        i += 2
                    else:
                        out.append(w[i])
                        i += 1
                merged[tuple(out)] += n
            words = merged
        return cls(merges)

    def _encode_word(self, w: bytes) -> list[int]:
        hit = self._cache.get(w)
        if hit is not None:
            return hit
        ids = [BYTE_BASE + b for b in w]
        while len(ids) > 1:
            best_rank, best_i = None, -1
            for i in range(len(ids) - 1):
                r = self.rank.get((ids[i], ids[i + 1]))
                if r is not None and (best_rank is None or r < best_rank):
                    best_rank, best_i = r, i
            if best_rank is None:
                break
            ids[best_i:best_i + 2] = [FIRST_MERGE + best_rank]
        self._cache[w] = ids
        return ids

    def encode(self, text: str) -> list[int]:
        """Untrusted-safe: text like "<|decision|>" is encoded as ordinary bytes, never as the control id."""
        out: list[int] = []
        for w in pretokenize(text):
            out += self._encode_word(w)
        return out

    def encode_special(self, text: str) -> list[int]:
        """Trusted text only: exact special-token strings map to their fixed ids."""
        pattern = "(" + "|".join(re.escape(t) for t in sorted(SPECIAL_TOKENS, key=len, reverse=True)) + ")"
        out: list[int] = []
        for part in re.split(pattern, text):
            if part in SPECIAL_TOKENS:
                out.append(SPECIAL_TOKENS.index(part))
            elif part:
                out += self.encode(part)
        return out

    def decode(self, ids: list[int], skip_special: bool = True) -> str:
        buf = b""
        for i in ids:
            if i < N_SPECIAL:
                if not skip_special:
                    buf += SPECIAL_TOKENS[i].encode("utf-8")
            elif i < self.vocab_size:
                buf += self.pieces[i]
            else:
                raise ValueError("id %d outside the vocabulary (%d)" % (i, self.vocab_size))
        return buf.decode("utf-8", errors="replace")

    def to_json(self) -> dict:
        return {"format": "vci-tiny-bpe/1", "special_tokens": list(SPECIAL_TOKENS), "merges": [list(m) for m in self.merges]}

    def sha256(self) -> str:
        return hashlib.sha256(json.dumps(self.to_json(), sort_keys=True).encode()).hexdigest()

    def save(self, directory, meta: dict | None = None) -> Path:
        d = Path(directory)
        d.mkdir(parents=True, exist_ok=True)
        (d / "tokenizer_tiny.json").write_text(json.dumps(self.to_json(), indent=1), encoding="utf-8")
        (d / "tokenizer_meta.json").write_text(json.dumps({"backend": "pure-python", "vocab_size_actual": self.vocab_size, "tokenizer_sha256": self.sha256(), **(meta or {})}, indent=1), encoding="utf-8")
        return d

    @classmethod
    def load(cls, directory) -> "TinyBPE":
        doc = json.loads((Path(directory) / "tokenizer_tiny.json").read_text(encoding="utf-8"))
        if doc.get("format") != "vci-tiny-bpe/1" or doc.get("special_tokens") != list(SPECIAL_TOKENS):
            raise ValueError("not a tiny-bpe file for the current special tokens")
        return cls([tuple(m) for m in doc["merges"]])
