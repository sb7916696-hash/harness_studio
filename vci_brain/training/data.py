"""Batches of control scenarios for training: tokenised once, grouped by length so little compute is spent on padding."""
from __future__ import annotations

import json
import random
from pathlib import Path

import torch

from vci_brain.scenario.render import to_ids

IGNORE = -100


def load_examples(tok, path: str | Path, limit: int | None = None) -> list[tuple[list[int], list[int]]]:
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if limit is not None and len(out) >= limit:
                break
            out.append(to_ids(tok, json.loads(line)))
    return out


def make_batches(examples, token_budget: int, seed: int, shuffle: bool = True) -> list[list[int]]:
    """Index batches whose padded size (longest example times count) stays within token_budget. Similar lengths share a batch."""
    rng = random.Random(seed)
    order = sorted(range(len(examples)), key=lambda i: (len(examples[i][0]), rng.random()))
    batches, current, longest = [], [], 0
    for i in order:
        n = len(examples[i][0]) - 1
        if current and max(longest, n) * (len(current) + 1) > token_budget:
            batches.append(current)
            current, longest = [], 0
        current.append(i)
        longest = max(longest, n)
    if current:
        batches.append(current)
    if shuffle:
        rng.shuffle(batches)
    return batches


def collate(examples, indices: list[int], pad_id: int) -> tuple[torch.Tensor, torch.Tensor]:
    """Next-token pairs: inputs are ids[:-1], targets labels[1:]. Right padding is safe under a causal mask; padded targets are ignored."""
    width = max(len(examples[i][0]) for i in indices) - 1
    x = torch.full((len(indices), width), pad_id, dtype=torch.long)
    y = torch.full((len(indices), width), IGNORE, dtype=torch.long)
    for row, i in enumerate(indices):
        ids, labels = examples[i]
        x[row, : len(ids) - 1] = torch.tensor(ids[:-1])
        y[row, : len(ids) - 1] = torch.tensor(labels[1:])
    return x, y
