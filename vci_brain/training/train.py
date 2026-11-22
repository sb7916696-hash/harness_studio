"""
Trains a VCI BRAIN model from random initialisation on the control scenarios (CPU, fp32). No pretrained weights are read.

    python -m vci_brain.training.train --preset vci-s --out vci_brain/artifacts/runs/vci-s-a --epochs 1

Writes to --out: checkpoint (weights.safetensors, config.json, metadata.json), train_state.pt (optimiser and step, so --resume
continues), log.jsonl (one line per log interval and per evaluation). Validation numbers are teacher-forced loss and token
accuracy on the reply; exact-match decoding is measured by the evaluation framework, not here.
"""
from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import torch

from vci_brain.config import PRESETS
from vci_brain.model import VCITransformer
from vci_brain.model.serialization import load_checkpoint, save_checkpoint
from vci_brain.tokenizer.vci_tokenizer import VCITokenizer
from vci_brain.training.data import collate, load_examples, make_batches

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "artifacts" / "data" / "vci"
TOKENIZER = ROOT / "tokenizer" / "vocabulary" / "v0"


def lr_at(step: int, total: int, peak: float, warmup: int, floor: float = 0.1) -> float:
    if step < warmup:
        return peak * (step + 1) / warmup
    progress = (step - warmup) / max(1, total - warmup)
    return peak * (floor + (1 - floor) * 0.5 * (1 + math.cos(math.pi * min(1.0, progress))))


@torch.no_grad()
def evaluate(model, examples, pad_id: int, token_budget: int) -> dict:
    model.eval()
    dev = next(model.parameters()).device
    loss_sum = 0.0
    correct = count = 0
    for batch in make_batches(examples, token_budget, seed=0, shuffle=False):
        x, y = collate(examples, batch, pad_id)
        logits = model(x.to(dev)).logits
        y = y.to(dev)
        mask = y != -100
        loss_sum += float(torch.nn.functional.cross_entropy(logits[mask], y[mask], reduction="sum"))
        correct += int((logits.argmax(-1)[mask] == y[mask]).sum())
        count += int(mask.sum())
    model.train()
    return {"loss": loss_sum / count, "token_accuracy": correct / count, "reply_tokens": count}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--preset", default="vci-s")
    ap.add_argument("--out", required=True)
    ap.add_argument("--epochs", type=float, default=1.0)
    ap.add_argument("--token-budget", type=int, default=8192, help="padded tokens per batch")
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--warmup", type=int, default=100)
    ap.add_argument("--weight-decay", type=float, default=0.1)
    ap.add_argument("--clip", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--eval-every", type=int, default=200)
    ap.add_argument("--save-every", type=int, default=200)
    ap.add_argument("--log-every", type=int, default=20)
    ap.add_argument("--limit-train", type=int, default=None)
    ap.add_argument("--limit-val", type=int, default=None)
    ap.add_argument("--max-steps", type=int, default=None)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--device", default=None, help="cpu or cuda (default: cuda when available)")
    ap.add_argument("--no-amp", action="store_true", help="on cuda, train in fp32 instead of fp16 mixed precision")
    ap.add_argument("--init", default=None, help="start from this project's own pretrained checkpoint (never an external model)")
    args = ap.parse_args(argv)

    torch.set_num_threads(args.threads)
    device = torch.device(args.device) if args.device else torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda" and not args.no_amp
    print(f"device {device}, mixed precision {use_amp}", flush=True)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tok = VCITokenizer(TOKENIZER)
    cfg = PRESETS[args.preset].with_changes(vocab_size=tok.vocab_size)
    model = VCITransformer(cfg, seed=args.seed)
    print(f"{args.preset}: {model.num_parameters():,} parameters, vocab {cfg.vocab_size}, from random init (seed {args.seed})", flush=True)

    if args.init:
        pretrained = load_checkpoint(args.init)
        if pretrained.cfg.fingerprint() != model.cfg.fingerprint():
            raise SystemExit(f"{args.init} has a different architecture from preset {args.preset}")
        if json.loads((Path(args.init) / "metadata.json").read_text(encoding="utf-8")).get("tokenizer_sha256") != tok.sha256:
            raise SystemExit("the pretrained checkpoint was trained with a different tokenizer")
        model.load_state_dict(pretrained.state_dict())
        print(f"initialised from {args.init} (own pretrained lineage)", flush=True)
    train = load_examples(tok, DATA / "train.jsonl", args.limit_train)
    val = load_examples(tok, DATA / "validation.jsonl", args.limit_val)
    epoch_batches = len(make_batches(train, args.token_budget, 0))
    total = int(epoch_batches * args.epochs)
    if args.max_steps:
        total = min(total, args.max_steps)
    print(f"train {len(train)} examples, {epoch_batches} batches/epoch, {total} steps; validation {len(val)}", flush=True)

    model.to(device)
    decay = [p for p in model.parameters() if p.dim() >= 2]
    no_decay = [p for p in model.parameters() if p.dim() < 2]
    opt = torch.optim.AdamW([{"params": decay, "weight_decay": args.weight_decay}, {"params": no_decay, "weight_decay": 0.0}],
                            lr=args.lr, betas=(0.9, 0.95))
    step = 0
    state_file = out / "train_state.pt"
    if args.resume and state_file.exists():
        st = torch.load(state_file, weights_only=False)
        model.load_state_dict(load_checkpoint(out).state_dict())
        opt.load_state_dict(st["optimizer"])
        step = st["step"]
        print(f"resumed at step {step}", flush=True)

    log = open(out / "log.jsonl", "a", encoding="utf-8")

    def write(rec: dict) -> None:
        log.write(json.dumps(rec) + "\n")
        log.flush()

    def save(final: bool = False) -> None:
        save_checkpoint(model, out, extra={"step": step, "preset": args.preset, "tokenizer_sha256": tok.sha256, "final": final})
        torch.save({"optimizer": opt.state_dict(), "step": step}, state_file)

    best_val = float('inf')
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)
    model.train()
    started, tokens_seen, window_loss, window_n = time.time(), 0, 0.0, 0
    epoch = step // epoch_batches
    batches = make_batches(train, args.token_budget, args.seed * 1000 + epoch)
    pos = step % epoch_batches
    while step < total:
        if pos >= len(batches):
            epoch += 1
            batches, pos = make_batches(train, args.token_budget, args.seed * 1000 + epoch), 0
        x, y = collate(train, batches[pos], tok.pad_id)
        pos += 1
        for g in opt.param_groups:
            g["lr"] = lr_at(step, total, args.lr, args.warmup)
        with torch.autocast(device_type=device.type, dtype=torch.float16, enabled=use_amp):
            loss = model(x.to(device), y.to(device)).loss
        if not torch.isfinite(loss):
            print("non-finite loss, stopping without saving the bad state", flush=True)
            return 1
        opt.zero_grad(set_to_none=True)
        scaler.scale(loss).backward()
        scaler.unscale_(opt)
        norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), args.clip))
        scaler.step(opt)
        scaler.update()
        step += 1
        tokens_seen += int(x.numel())
        window_loss += float(loss.detach())
        window_n += 1
        if step % args.log_every == 0:
            el = time.time() - started
            rec = {"step": step, "of": total, "loss": round(window_loss / window_n, 4), "lr": opt.param_groups[0]["lr"],
                   "grad_norm": round(norm, 3), "tok_per_s": round(tokens_seen / el), "elapsed_min": round(el / 60, 1)}
            write(rec)
            print(json.dumps(rec), flush=True)
            window_loss, window_n = 0.0, 0
        if step % args.eval_every == 0 or step == total:
            ev = evaluate(model, val, tok.pad_id, args.token_budget)
            write({"step": step, "validation": ev})
            print(f"  validation @ {step}: loss {ev['loss']:.4f} token_acc {ev['token_accuracy']:.4f}", flush=True)
            if ev["loss"] < best_val:
                best_val = ev["loss"]
                save_checkpoint(model, out / "best", extra={"step": step, "val_loss": best_val, "preset": args.preset, "tokenizer_sha256": tok.sha256})
                print(f"  new best validation loss {best_val:.4f}: saved to {out / 'best'}", flush=True)
        if step % args.save_every == 0:
            save()
    save(final=True)
    print("done", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
