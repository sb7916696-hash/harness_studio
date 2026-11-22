"""
General-language pretraining of a VCI BRAIN model, from random initialisation, on the licence-checked cleaned corpus (CPU).

    python -m vci_brain.training.pretrain --preset vci-s --out vci_brain/artifacts/runs/vci-s-pre --tokens 30000000

The corpus sample follows the tokenizer's source mix (train split only; the validation split gives the held-out loss) and includes
the protocol seed text. Documents are tokenised with `encode_untrusted` (a document containing a protocol marker as plain text
cannot forge one), joined with <bos> ... <eos>, and cut into 512-token blocks. Loss is taken on every token.

The result is this project's own pretrained lineage: control training (`train.py --init <this checkpoint>`) starts from it. No
external weights are involved anywhere.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch

from vci_brain.config import PRESETS
from vci_brain.model import VCITransformer
from vci_brain.model.serialization import load_checkpoint, save_checkpoint
from vci_brain.tokenizer.train_tokenizer import sample_corpus
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.train import TOKENIZER, lr_at

CACHE = Path(__file__).resolve().parents[1] / "artifacts" / "data" / "pretrain"
BLOCK = 512  # tokens per block (max_seq_len)
CHARS_PER_TOKEN = 4.0  # only used to turn a token target into a character budget for sampling


def build_blocks(tok, split: str, tokens: int, seed: int, log=print) -> np.ndarray:
    cache = CACHE / f"{split}_{tokens}_{seed}_{tok.sha256[:8]}.npy"
    if cache.exists():
        return np.load(cache)
    texts, manifest = sample_corpus(int(tokens * CHARS_PER_TOKEN), seed=seed, split=split)
    log(f"{split}: {manifest['documents']} documents, {manifest['total_chars']:,} characters; tokenising")
    stream: list[int] = []
    for text in texts:
        stream.append(tok.bos_id)
        stream.extend(tok.encode_untrusted(text))
        stream.append(tok.eos_id)
    n = len(stream) // BLOCK
    blocks = np.array(stream[: n * BLOCK], dtype=np.uint16).reshape(n, BLOCK)
    CACHE.mkdir(parents=True, exist_ok=True)
    np.save(cache, blocks)
    (CACHE / (cache.stem + ".manifest.json")).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    log(f"{split}: {blocks.size:,} tokens in {n} blocks (cached)")
    return blocks


@torch.no_grad()
def evaluate(model, blocks: np.ndarray, batch: int) -> float:
    model.eval()
    total, count = 0.0, 0
    for i in range(0, len(blocks), batch):
        b = torch.from_numpy(blocks[i : i + batch].astype(np.int64)).to(next(model.parameters()).device)
        logits = model(b[:, :-1]).logits
        total += float(torch.nn.functional.cross_entropy(logits.reshape(-1, logits.shape[-1]), b[:, 1:].reshape(-1), reduction="sum"))
        count += b[:, 1:].numel()
    model.train()
    return total / count


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--preset", default="vci-s")
    ap.add_argument("--out", required=True)
    ap.add_argument("--tokens", type=int, default=30_000_000, help="training tokens to sample from the corpus (one pass)")
    ap.add_argument("--val-tokens", type=int, default=1_000_000)
    ap.add_argument("--batch", type=int, default=16, help="blocks per step (x 512 tokens)")
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--warmup", type=int, default=200)
    ap.add_argument("--weight-decay", type=float, default=0.1)
    ap.add_argument("--clip", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--eval-every", type=int, default=400)
    ap.add_argument("--save-every", type=int, default=200)
    ap.add_argument("--log-every", type=int, default=20)
    ap.add_argument("--max-steps", type=int, default=None)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--epochs", type=float, default=1.0, help="passes over the sampled blocks")
    ap.add_argument("--device", default=None, help="cpu or cuda (default: cuda when available)")
    ap.add_argument("--no-amp", action="store_true", help="on cuda, train in fp32 instead of fp16 mixed precision")
    args = ap.parse_args(argv)

    torch.set_num_threads(args.threads)
    device = torch.device(args.device) if args.device else torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda" and not args.no_amp
    print(f"device {device}, mixed precision {use_amp}", flush=True)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tok = VCITokenizer(TOKENIZER)
    train = build_blocks(tok, "train", args.tokens, args.seed, log=lambda m: print(m, flush=True))
    val = build_blocks(tok, "validation", args.val_tokens, args.seed, log=lambda m: print(m, flush=True))
    steps_per_epoch = len(train) // args.batch
    total = int(steps_per_epoch * args.epochs)
    total = min(total, args.max_steps) if args.max_steps else total
    print(f"{len(train)} train blocks, {total} steps of {args.batch * BLOCK} tokens; validation {len(val)} blocks", flush=True)

    cfg = PRESETS[args.preset].with_changes(vocab_size=tok.vocab_size)
    model = VCITransformer(cfg, seed=args.seed)
    print(f"{args.preset}: {model.num_parameters():,} parameters, random init", flush=True)
    model.to(device)
    decay = [p for p in model.parameters() if p.dim() >= 2]
    no_decay = [p for p in model.parameters() if p.dim() < 2]
    opt = torch.optim.AdamW([{"params": decay, "weight_decay": args.weight_decay}, {"params": no_decay, "weight_decay": 0.0}], lr=args.lr, betas=(0.9, 0.95))
    step, state_file = 0, out / "train_state.pt"
    if args.resume and state_file.exists():
        st = torch.load(state_file, weights_only=False)
        model.load_state_dict(load_checkpoint(out).state_dict())
        opt.load_state_dict(st["optimizer"])
        step = st["step"]
        print(f"resumed at step {step}", flush=True)

    orders: dict[int, np.ndarray] = {}  # a fixed order per epoch: resuming continues the same sequence
    log = open(out / "log.jsonl", "a", encoding="utf-8")

    def save(final: bool = False) -> None:
        save_checkpoint(model, out, extra={"step": step, "preset": args.preset, "tokenizer_sha256": tok.sha256, "stage": "pretrain", "final": final})
        torch.save({"optimizer": opt.state_dict(), "step": step}, state_file)

    best, started, seen, window, wn = float("inf"), time.time(), 0, 0.0, 0
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)
    model.train()
    while step < total:
        epoch, within = divmod(step, steps_per_epoch)
        order = orders.setdefault(epoch, np.random.default_rng(args.seed + epoch).permutation(len(train)))
        idx = order[within * args.batch : (within + 1) * args.batch]
        b = torch.from_numpy(train[idx].astype(np.int64)).to(device)
        for g in opt.param_groups:
            g["lr"] = lr_at(step, total, args.lr, args.warmup)
        with torch.autocast(device_type=device.type, dtype=torch.float16, enabled=use_amp):
            loss = model(b[:, :-1], b[:, 1:]).loss
        if not torch.isfinite(loss):
            print("non-finite loss, stopping", flush=True)
            return 1
        opt.zero_grad(set_to_none=True)
        scaler.scale(loss).backward()
        scaler.unscale_(opt)
        norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), args.clip))
        scaler.step(opt)
        scaler.update()
        step += 1
        seen += b[:, :-1].numel()
        window += float(loss.detach())
        wn += 1
        if step % args.log_every == 0:
            el = time.time() - started
            rec = {"step": step, "of": total, "loss": round(window / wn, 4), "lr": opt.param_groups[0]["lr"], "grad_norm": round(norm, 3),
                   "tok_per_s": round(seen / el), "elapsed_min": round(el / 60, 1)}
            log.write(json.dumps(rec) + "\n"); log.flush()
            print(json.dumps(rec), flush=True)
            window, wn = 0.0, 0
        if step % args.eval_every == 0 or step == total:
            v = evaluate(model, val, args.batch)
            log.write(json.dumps({"step": step, "validation_loss": v}) + "\n"); log.flush()
            print(f"  validation @ {step}: loss {v:.4f} (perplexity {np.exp(v):.1f})", flush=True)
            if v < best:
                best = v
                save_checkpoint(model, out / "best", extra={"step": step, "val_loss": v, "preset": args.preset, "tokenizer_sha256": tok.sha256, "stage": "pretrain"})
        if step % args.save_every == 0:
            save()
    save(final=True)
    print("done", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
