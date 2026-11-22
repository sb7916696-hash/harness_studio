"""
Exact and near-duplicate detection.

Exact: the same text after lower-casing and collapsing whitespace.
Near: MinHash over word 5-grams (64 permutations), banded for candidate search (8 bands of 8 rows, which
catches pairs from about 0.77 Jaccard similarity upward), then each candidate is confirmed by the signature
agreement (>= 0.8) before it is merged. Approximations, stated so the numbers are read correctly:

- only the first 3,000 word 5-grams of a document are hashed, so two long documents that differ only
  after that point count as duplicates;
- inside a band bucket each member is compared with the bucket's first member only, so in a very large
  cluster of templates a few members can be missed by one band (the other bands usually catch them).

All hashing is deterministic (CRC32 and BLAKE2, no Python hash seed), so a rerun gives the same result.
"""
from __future__ import annotations

import hashlib
import re
import zlib
from dataclasses import dataclass

import numpy as np

N_PERM, BANDS, ROWS = 64, 8, 8
SHINGLE = 5
MAX_SHINGLES = 3000
MIN_TOKENS = 20
AGREEMENT = 0.8
_PRIME = np.uint64(4294967311)  # the smallest prime above 2**32
_WORD = re.compile(r"\w+")
_SPACE = re.compile(r"\s+")

_rng = np.random.default_rng(20261112)
_A = _rng.integers(1, int(_PRIME), N_PERM, dtype=np.uint64)
_B = _rng.integers(0, int(_PRIME), N_PERM, dtype=np.uint64)


def exact_key(text: str) -> int:
    digest = hashlib.blake2b(_SPACE.sub(" ", text.lower()).strip().encode("utf-8"), digest_size=8).digest()
    return int.from_bytes(digest, "big")


def signature(text: str, shingle: int = SHINGLE, min_tokens: int = MIN_TOKENS) -> np.ndarray | None:
    """64 MinHash values, or None when the text is too short to compare meaningfully.

    The defaults are the cleaning pipeline's (word 5-grams, 20 tokens). Short texts such as user requests use
    `shingle=3, min_tokens=6` (scenario dataset checks)."""
    tokens = _WORD.findall(text.lower())
    if len(tokens) < min_tokens:
        return None
    count = min(len(tokens) - shingle + 1, MAX_SHINGLES)
    hashes = np.fromiter(
        (zlib.crc32(" ".join(tokens[i : i + shingle]).encode("utf-8")) for i in range(count)), dtype=np.uint64, count=count
    )
    mixed = (_A[:, None] * hashes[None, :] + _B[:, None]) % _PRIME
    return (mixed.min(axis=1) & np.uint64(0xFFFFFFFF)).astype(np.uint32)


def band_keys(sig: np.ndarray) -> np.ndarray:
    keys = np.empty(BANDS, dtype=np.uint64)
    for band in range(BANDS):
        digest = hashlib.blake2b(sig[band * ROWS : (band + 1) * ROWS].tobytes(), digest_size=8).digest()
        keys[band] = int.from_bytes(digest, "big")
    return keys


class _UnionFind:
    def __init__(self, n: int) -> None:
        self.parent = np.arange(n, dtype=np.int64)

    def find(self, x: int) -> int:
        parent = self.parent
        root = x
        while parent[root] != root:
            root = parent[root]
        while parent[x] != root:
            parent[x], x = root, parent[x]
        return int(root)

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


@dataclass
class DuplicateResult:
    #: 0 = kept, 1 = exact duplicate, 2 = near duplicate.
    verdict: np.ndarray
    #: For each dropped document, the index of the document that was kept in its place.
    kept_instead: np.ndarray


def find_duplicates(exact: np.ndarray, sigs: np.ndarray, has_sig: np.ndarray, rank: np.ndarray) -> DuplicateResult:
    """`rank` orders documents by which one to keep (lower is kept first); it must be a total order."""
    n = len(exact)
    verdict = np.zeros(n, dtype=np.int8)
    kept_instead = np.full(n, -1, dtype=np.int64)

    # Exact duplicates: in each group the lowest rank survives.
    order = np.lexsort((rank, exact))
    first_of_group = -1
    for position in range(n):
        i = int(order[position])
        if position > 0 and exact[i] == exact[int(order[position - 1])]:
            verdict[i], kept_instead[i] = 1, first_of_group
        else:
            first_of_group = i

    # Near duplicates among the survivors that have a signature.
    alive = np.flatnonzero((verdict == 0) & has_sig)
    if len(alive) > 1:
        uf = _UnionFind(n)
        sub = sigs[alive]
        keys = np.empty((len(alive), BANDS), dtype=np.uint64)
        for row in range(len(alive)):
            keys[row] = band_keys(sub[row])
        by_rank = np.argsort(rank[alive], kind="stable")
        for band in range(BANDS):
            order_b = by_rank[np.argsort(keys[by_rank, band], kind="stable")]
            sorted_keys = keys[order_b, band]
            boundaries = np.flatnonzero(np.diff(sorted_keys)) + 1
            for group in np.split(np.arange(len(order_b)), boundaries):
                if len(group) < 2:
                    continue
                members = order_b[group]
                rep = members[0]
                agree = (sub[members[1:]] == sub[rep]).mean(axis=1)
                for member, score in zip(members[1:], agree):
                    if score >= AGREEMENT:
                        uf.union(int(alive[rep]), int(alive[member]))
        roots: dict[int, int] = {}
        for i in alive[np.argsort(rank[alive], kind="stable")]:
            root = uf.find(int(i))
            if root not in roots:
                roots[root] = int(i)  # the best-ranked member of the cluster is the first seen
            elif roots[root] != int(i):
                verdict[i], kept_instead[i] = 2, roots[root]
    return DuplicateResult(verdict, kept_instead)
