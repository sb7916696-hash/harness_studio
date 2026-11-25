# Tokenizer v0: what was lost, the rebuild plan, and the small baseline that runs now

Status 2026-11-25. Class label: **new code, unit-tested on a tiny in-memory corpus; no corpus download, no large training run.**
Code: `vci_brain/tokenizer/tiny_bpe.py` (pure Python), `vci_brain/tokenizer/train_tiny.py` (CLI), `vci_brain/tests/unit/test_tokenizer_tiny.py`.
Existing, unchanged: `train_tokenizer.py`, `vci_tokenizer.py`, `tokenizer_config.py`, `protocol_seed.py`, `compare.py`, `docs/vci-brain/TOKENIZER_REPORT.md`.

## 1. What exists and what is lost

| Part | State |
|---|---|
| Pipeline code (`train_tokenizer.py`, `compare.py`, `vci_tokenizer.py`, `protocol_seed.py`, `tokenizer_config.py`) | **present**, reviewed, unchanged |
| The trained artifact `vci_brain/tokenizer/vocabulary/v0/` (byte-level BPE, 8,192 tokens, SHA-256 prefix `e86e4e4c1f29851f`) | **lost**. `test_tokenizer_v0.py` skips with "BLOCKED BY ARTIFACT" |
| The cleaned corpus (`vci_brain/artifacts/data/clean/`, 101.7M characters from 12 sources, plus 4,000 protocol-seed documents) | **lost** (only `artifacts/runs/` remains) |
| Reports (`tokenizer/reports/*.json`) | not in the tree; `docs/vci-brain/TOKENIZER_REPORT.md` keeps the numbers (BPE beat Unigram by 12-16%; 8,192 chosen by the 8% rule) |

Consequence: **v0 cannot be reproduced bit for bit.** The report says retraining from the same data reproduces the hash; the data is gone, so any rebuilt
tokenizer is a new version (call it v1), the pinned hash in `test_tokenizer_v0.py` must not be edited to match it, and any model trained on a rebuilt
tokenizer records the new hash. Do not fabricate a v0 directory.

## 2. First decide whether you need your own tokenizer at all

- **Fine-tuning a pretrained base (BotPsy 0.8B, Qwen, anything with weights): keep that model's own tokenizer.** The embeddings are tied to it. Replacing
  it destroys the pretrained knowledge. For the staged plan in `RLVR_TRAINING_READINESS.md` (SFT of a small base, then RLVR) there is nothing to rebuild.
- **Training a model from random weights (the `vci_brain` route): you need your own tokenizer**, and its size is a real design choice: the embedding
  matrix is 15% of vci-s at 8,192 tokens and 41% at 32,768 (`TOKENIZER_REPORT.md` section 2). A router that only reads short requests and emits JSON does
  not need a 32k vocabulary.
- The notes in `test_tokenizer_v0.py` say the custom pipeline is "superseded by BotPsy-0.8B". This plan only matters if the owner returns to from-scratch
  training. It is written so that decision can be made later at no cost.

## 3. Contract any tokenizer for this project must keep (already encoded in `tokenizer_config.py`)

1. Ids 0-30 are the fixed specials (`<pad> <bos> <eos> <unk>`, six protocol markers, five placeholders, sixteen reserved), in every vocabulary size and algorithm.
2. Byte level: any text round-trips exactly and `<unk>` is never produced.
3. Untrusted text cannot forge a control token (`encode_untrusted`: control strings are split before encoding).
4. The trained model records the SHA-256 of `tokenizer.json`; loading refuses a mismatch; changing the tokenizer after training means a new version and retraining.
5. Evaluate compression per category (technical, prose, conversational) on held-out documents, never on training text.

## 4. The rebuild plan (full size, needs the owner's decisions)

| Step | What | Cost | Needs owner approval? |
|---|---|---|---|
| 1 | Re-collect the sources named in `V0_MIX` (`vci_brain/data/collection/`, licences in `docs/vci-brain/DATA_LICENSES.md`) | large downloads (tens of GB raw; Stack v2, Wikipedia, Stack Exchange) | **yes: downloads and disk** |
| 2 | Clean (`vci_brain/data/cleaning/pipeline.py`: normalise NFC, dedupe, filter, scrub PII) | hours of CPU | no |
| 3 | Add domain text: the RLVR export (`request` and message contents of `routing_sft` rows, `docs/engineering/RLVR_DATASET_SCHEMA.md`) and `protocol_seed.build_seed(4000)`. Real routing text is the most valuable and also the smallest part: weight it so it is not drowned (`V0_MIX` style share, `DOC_CAP` per document) | minutes | no |
| 4 | Train byte-level BPE with `train_tokenizer.py --algorithm bpe --vocab-size 8192 --version v1` (reported: 41 s on CPU for 100M characters) | minutes, ~2 GB RAM | no |
| 5 | Compare on held-out categories with `compare.py` (rule written before the result, as in v0) | minutes | no |
| 6 | Pin the new hash in a new test (`test_tokenizer_v1.py`); leave the v0 test skipping | trivial | no |

Step 1 is the only expensive and consent-bound step. Everything after it is cheap.

## 5. The baseline that runs now (CPU-light, no downloads)

```
python -m vci_brain.tokenizer.train_tiny --out D:\tok-tiny --corpus export\routing_sft.train.jsonl --protocol-seed 300 --vocab-size 512
python -m pytest vci_brain/tests/unit/test_tokenizer_tiny.py -q
```

`train_tiny` reads `.txt` or the `.jsonl` of an RLVR export, optionally adds N protocol-seed snippets (real catalog identifiers, no user data), and trains
with the `tokenizers` package when it is installed (same byte-level BPE settings as `train_tokenizer.py`; version 0.23.2 is present on this machine) or
with `TinyBPE`, a 150-line pure-Python byte-level BPE with the same id layout (31 specials, 256 bytes, merges from id 287). A vocabulary must be at least 287
(specials plus bytes); 512 to 2,048 is the useful range for a few thousand short requests.

The unit test (`test_tokenizer_tiny.py`, tiny corpus, milliseconds) checks: id layout, exact round trip for empty, accented, CJK, emoji, control characters
and special-token text; compression on domain text; deterministic merges; that untrusted text cannot produce a control id; save/load; the CLI on `.txt` and
`.jsonl`; and (when `tokenizers` is importable) that the Hugging Face backend keeps ids 0-30 and round-trips.

Limits, stated plainly: this baseline is **not** a replacement for v0. A tokenizer trained on a few thousand routing requests has never seen general
English, code or other languages beyond bytes, so it compresses them poorly (byte fallback keeps it correct, not efficient). It is for plumbing tests,
dataset-size experiments and a first from-scratch router, not for anything that must read arbitrary repository text. The measured throughput of the real
models (`vci_brain/benchmarks/throughput_cpu.json`) used vocab 8,192; a 512-token vocabulary shrinks the embedding table by 16x, which is a different
model, so do not compare numbers across them.
