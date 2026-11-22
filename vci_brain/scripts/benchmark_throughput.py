"""
Measures real CPU training throughput of the VCI BRAIN presets (fp32, AdamW) and, from it, how long a
given token budget would take. Run it with nothing else using the CPU.

    python -m vci_brain.scripts.benchmark_throughput [preset ...] [--seq 256] [--batch 8] [--steps 3]

Nothing here is estimated from a formula except the last table, which divides a token budget by the
tokens per second that were measured.
"""
from __future__ import annotations

import argparse
import json
import platform
import time
from pathlib import Path

import torch

from vci_brain.config import PRESETS
from vci_brain.model import VCITransformer


TRAINED_VOCAB = 8192  # vci_brain/tokenizer: the pinned tokenizer; presets still carry a 16,384 placeholder vocabulary


def rss_gb() -> float | None:
    try:
        import psutil  # type: ignore

        return psutil.Process().memory_info().rss / 1e9
    except Exception:
        return None


def measure(name: str, seq: int, batch: int, steps: int, vocab_size: int | None = TRAINED_VOCAB) -> dict:
    """`vocab_size` defaults to the pinned tokenizer's 8,192 (the size every trained model has); None keeps the preset's 16,384 placeholder."""
    cfg = PRESETS[name].with_changes(max_seq_len=max(seq, 64), **({} if vocab_size is None else {"vocab_size": vocab_size}))
    model = VCITransformer(cfg, seed=0)
    optimiser = torch.optim.AdamW(model.parameters(), lr=1e-3)
    g = torch.Generator().manual_seed(0)
    x = torch.randint(0, cfg.vocab_size, (batch, seq + 1), generator=g)

    def step() -> None:
        loss = model(x[:, :-1], targets=x[:, 1:]).loss
        optimiser.zero_grad()
        loss.backward()
        optimiser.step()

    step()  # warm-up: allocations, thread pool
    started = time.perf_counter()
    for _ in range(steps):
        step()
    seconds = (time.perf_counter() - started) / steps
    tokens_per_second = batch * seq / seconds
    n = model.num_parameters()
    assert n == cfg.param_count(), "config formula and the real model object disagree"
    # Inference: one forward pass over the whole batch, no gradients (prefill speed; no KV-cache decoding is measured here).
    model.eval()
    with torch.no_grad():
        model(x[:, :-1])
        started = time.perf_counter()
        for _ in range(steps):
            model(x[:, :-1])
        inf_seconds = (time.perf_counter() - started) / steps
    return {
        "preset": name,
        "vocab_size": cfg.vocab_size,
        "parameters": n,
        "inference_seconds_per_batch": round(inf_seconds, 3),
        "inference_tokens_per_second": round(batch * seq / inf_seconds),
        "seq": seq,
        "batch": batch,
        "seconds_per_step": round(seconds, 3),
        "tokens_per_second": round(tokens_per_second),
        "effective_gflops": round(6 * n * tokens_per_second / 1e9, 1),
        "rss_gb_after": None if rss_gb() is None else round(rss_gb(), 2),
    }


def fmt_duration(seconds: float) -> str:
    if seconds < 3 * 86400:
        return f"{seconds / 3600:.1f} h"
    return f"{seconds / 86400:.1f} days"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("presets", nargs="*", default=["vci-xs", "vci-s", "vci-m", "vci-l"])
    parser.add_argument("--seq", type=int, default=256)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--steps", type=int, default=3)
    parser.add_argument("--out", type=str, default="")
    parser.add_argument("--threads", type=int, default=0, help="torch CPU threads (0 = torch default); recorded in the report")
    parser.add_argument("--vocab-size", type=int, default=TRAINED_VOCAB, help="0 keeps each preset's own (placeholder) vocabulary")
    parser.add_argument("--note", type=str, default="", help="free text stored in the report, e.g. what else was running")
    args = parser.parse_args()

    if args.threads:
        torch.set_num_threads(args.threads)
    results = []
    for name in args.presets:
        r = measure(name, args.seq, args.batch, args.steps, args.vocab_size or None)
        results.append(r)
        print(json.dumps(r), flush=True)

    print("\nTime for a token budget at the MEASURED speed (training only; no evaluation, no restarts):")
    print(f"{'preset':8} {'params':>9} | {'20 tok/param':>22} | {'1B tokens':>10} | {'200M tokens':>11}")
    for r in results:
        n, tps = r["parameters"], r["tokens_per_second"]
        print(f"{r['preset']:8} {n / 1e6:7.1f}M | {20 * n / 1e9:5.2f}B = {fmt_duration(20 * n / tps):>12} | {fmt_duration(1e9 / tps):>10} | {fmt_duration(2e8 / tps):>11}")

    report = {
        "measured_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "machine": {"platform": platform.platform(), "python": platform.python_version(), "torch": torch.__version__, "threads": torch.get_num_threads(), "gpu": torch.cuda.is_available()},
        "note": args.note,
        "settings": {"seq": args.seq, "batch": args.batch, "steps": args.steps, "dtype": "float32", "optimiser": "AdamW"},
        "results": results,
    }
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
