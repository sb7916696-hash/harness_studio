# RLVR training readiness: data, evaluation, comparison, staged plan

Status 2026-11-25. Class label: **planning document plus tested tooling. Nothing was trained, no model was run, no server was started.**
Numbers marked "estimate" are derived from the measured CPU throughput in `vci_brain/benchmarks/throughput_cpu.json` and
`docs/vci-brain/TRAINING_COMPUTE_ESTIMATE.md` or from background knowledge; they have not been measured for these training jobs. Measure on a 1% run first.
Related: `RLVR_MODEL_PROGRESS.md` (concepts, rewards, anti-hacking), `RLVR_DATASET_SCHEMA.md` (export), `RLVR_TOKENIZER_PLAN.md`,
`docs/engineering/live/brain-model-selection.md` (measured model comparison).

## 1. Where we really are

| Asset | State |
|---|---|
| Verified routing data | **1 usable row** (dry run of the exporter on the real data dir, 2026-11-25; 0 trajectories; the ledger holds 8 infrastructure failures, 6 unverified passes, 1 verified pass) |
| Export pipeline (records to JSONL, splits, redaction, counts) | built, unit-tested on mock fixtures |
| Tool-call format rows | 40 template rows from the evaluation DEV items (synthetic, `toolcall_sft`) |
| Held-out evaluation set | 70 held-out + 40 dev hand-labelled items (`scripts/live/eval_set.json`); extension mechanism added (section 5) |
| Baselines measured on it | Qwen3.5 4B, Spark-X2.5 4B, Qwen3 4B, BotPsy 0.8B, Qwen3.5 2B (`docs/engineering/live/data/model_eval_*.json`) |
| Compute | CPU only, about 110-150 effective GFLOPS for fp32 training on 4 threads, shared and heat-limited; no GPU |

The honest reading: the bottleneck is **data, not compute and not code**. The live recorder (`session/rlvr-hook.ts`) writes a trajectory per routed turn,
but the data dir has none yet, and prompt text is only kept when the recorder opens with `storePrompts` (the hook currently stores the hash only; the
exporter falls back to the task's request text, which exists). Until the live path has run for weeks, training would fit noise.

## 2. How much data, of which kind, for a small routing model

"Small routing model" here means a 0.5-1B decoder (BotPsy 0.8B class) or a from-scratch model of 6-40M parameters that must reproduce what the evaluation
scores: a JSON reply with intent, level, an accepted decision (execute / refuse / needs_information), an optional named application, a calibrated
confidence, and a valid nested `decision_evaluate` tool call.

| Data kind | Purpose | Minimum to try | Comfortable | Source today |
|---|---|---|---|---|
| Tool-call format rows | teach the nested `decision_evaluate` JSON | 500 varied rows | 2,000 | 40 templates; vary requests, candidates and criteria wording (template generator is cheap; keep the schema check) |
| Routing SFT rows (verified decision per request) | teach intent/level/app choice | 1,000, at least 30 per (app, level) cell the router must choose between | 5,000-10,000 | 1 real row; the live path adds a few a day, so use the internal benchmark generator for volume (synthetic, label it) |
| Refusal and needs_information rows | teach the two non-execute decisions (the baselines are weakest here: refusal recall 0.31-0.75, ambiguity recall 0-0.75) | 300 each, written by hand or from policy tests, never labelled by a model | 1,000 each | none in the export (the harness verifies code passes, not refusals): needs a hand-written source, kept out of the evaluation items |
| Reward / preference rows | RLVR stage and reward analysis | a prompt set of 1,000+ where the model passes 10-90% of the time (others give no gradient) | several thousand prompts, 4-8 samples each | 0 real rows |
| Held-out evaluation | measure honestly | 70 items (now) | 300+ so a 0.05 difference is detectable | 70 |

Format alignment (open item, must be done before real training): the exporter's routing target is `{"intent","level","app"}`, while
`scripts/live/model_eval.py` scores the worker's reply (`worker.decide`: `kind`, `intent` from the 16-label set, `level`, `time`, `decision`, optional `named`).
Training on one format and scoring on the other measures nothing. Before stage 1, add a second assistant-target renderer that emits exactly the worker reply
schema (the prompt template in `vci_brain/inference/backends/prompts.py` `user_turn`) and keep the label vocabulary of `eval_set.json` (`bug_fix`,
`refuse` ...) rather than the keyword intents of `outcomes/intent.ts` (`fix`, `implement` ...). That mapping is a labelling decision for the owner.

Why not just train on the 110 evaluation items: they are the measuring stick. Dev items (40) may be used for prompt tuning and are already used for tool-call
template rows; held-out items (70, plus every extension item) are never training data. The exporter and `model_eval_extend.py leak-check` enforce it.

## 3. What the held-out evaluation measures

`scripts/live/model_eval.py` (raw rows) and `scripts/live/model_eval_report.py` (scores). For each item the model's reply is judged against the hand label; no
model grades anything. On the held-out split, per trial and averaged:

- **json_ok**: reply parsed and passed the worker's schema validation.
- **intent / level accuracy**: reply value inside the item's accepted set (`intents`, `levels`).
- **decision accuracy**: the final worker decision (execute / refuse / needs_information) equals the label; **ambiguity recall** (unclear requests caught);
  **refusal recall and precision**; **app_named_recall** (an application the user named is recognised).
- **calibration**: ECE (5 bins) of stated confidence against intent correctness, plus the decision version. The confidence floor is chosen on dev only.
- **composite reward**: the RLVR reward of `rlvr/rewards.ts` mirrored weight by weight (outcome 1.0, tool 0.05, schema 0.05, routing 0.20, latency 0.05, fallback
  0.05, shaping cap 0.1, over-provisioning 0.25 per level), verdict = decision equals label. The number a training run's reward should track.
- **toolcall**: validity of the nested `decision_evaluate` call (jsonschema plus semantic checks) over 16 dev requests x trials.
- **performance**: median/p95 decision time, cold time to first token, prefill/decode tokens per second, peak memory (CPU, shared machine: indicative only).

Limits that matter for training decisions: 70 items means a 95% interval of about plus or minus 0.10 on an accuracy near 0.8, so differences under 0.10 are
noise (Qwen3.5 4B 0.857 vs Spark 0.843 is such a case); greedy decoding makes repeated trials identical; labels are single-annotator; the set is small enough to
overfit by repeated tuning, hence the extension mechanism.

## 4. Comparing a new model with Qwen3.5 4B and BotPsy, with the same report

1. Add the model to `openclaw-config/brain-models.json` (a GGUF with the same launch flags as production). This file belongs to another package; a trained
   model has to be converted to GGUF first (llama.cpp `convert_hf_to_gguf.py`; not done here).
2. Run once, on a quiet machine, one model at a time: `python scripts/live/model_eval.py --model <name> [--include-extra]`. It writes
   `docs/engineering/live/data/model_eval_<name>.json` including the evaluation-set **fingerprint**.
3. `python scripts/live/model_eval_report.py` prints one table for every model. If the models were run on different item sets it scores only the shared items
   and says so (`--all-items` overrides). Run on the base set, it reproduces the published numbers exactly (checked 2026-11-25: Qwen3.5 4B composite 1.04,
   decision 0.86; BotPsy 0.82 / 0.73).
4. `python scripts/rlvr/compare_models.py qwen3.5-4b <name>` and `... botpsy-0.8b <name>` give paired differences with a 95% bootstrap interval and an exact
   McNemar test on decision accuracy. Reproduced on the existing data: Qwen3.5 4B beats BotPsy by 0.13 on decision accuracy (interval -0.24 to -0.01 for
   BotPsy minus Qwen, McNemar p = 0.049); Qwen3.5 4B vs Spark shows no clear difference.
5. Adoption gate (proposal for the owner to change): decision accuracy interval above BotPsy's, tool-call validity at least 0.9, intent ECE at most 0.10,
   not clearly worse than Qwen3.5 4B on composite, **and** the same conclusion on the extended set. Always report pass@1 and pass@k for sampled RL models
   (RLVR can raise pass@1 and lower pass@k) and keep a no-training and a random-reward control (`RLVR_MODEL_PROGRESS.md` section 7).

## 5. Extending the held-out set safely

Never edit `eval_set.json` (it is rebuilt by `build_eval_set.py` and the published results were measured on it). Extension items live in
`scripts/live/eval_set_extra.json`, appended only by:

```
python scripts/live/model_eval_extend.py add new_items.json [--train-data EXPORT_DIR]       # dry run: shows accepted/rejected
python scripts/live/model_eval_extend.py add new_items.json --write [--train-data EXPORT_DIR]
python scripts/live/model_eval_extend.py validate
python scripts/live/model_eval_extend.py leak-check EXPORT_DIR
```

Enforced: required fields and allowed values (decision, intents, levels), `labelled_by: "hand"` (a model may never label), ambiguous items must expect
`needs_information`, no exact or near-duplicate (word Jaccard >= 0.85) of any existing item or of any training row given with `--train-data`, ids `x001...`
append-only, and every written item is hash-locked in `eval_set_extra.lock.json` so `validate` fails if a label is edited later (retire a wrong item by adding
its id to `retired` in the lock file and adding a corrected new item). Default evaluation runs still use the base set only; `--include-extra` adds the
extension, and the report refuses to mix models run on different sets silently. `model_eval_items.fingerprint` identifies the exact set a result was measured on.
Good new items: real failures of the baselines, categories that are thin (refusal, ambiguity, named apps with four candidates), other languages. Write 30-50 at a
time, look at the rejected list, then run all baselines on the extension once so old and new models stay comparable.

## 6. Staged plan

| Stage | What | Gate to continue | CPU-only (this laptop) | GPU (a free Kaggle T4-class session, 16 GB; estimate) |
|---|---|---|---|---|
| 0. Collect | Turn on trajectory recording with prompt text stored (`storePrompts`; privacy: local, never committed), run the internal benchmark weekly, hand-write refusal and ambiguity rows, extend the held-out set to 150-300 items | exporter manifest shows at least 1,000 verified routing rows, at least 30 per (app, level) cell, held-out evaluation at least 150 items | no training load; the cost is calendar time (weeks), not hours | none |
| 1. SFT of a small base | LoRA on BotPsy 0.8B (or a 135M-360M base) with routing + refusal/ambiguity + tool-call rows in the worker reply format | beats BotPsy 0.8B (0.73 decision) with a paired interval excluding 0 on held-out, tool-call validity at least 0.9 | 0.8B LoRA: about 4.8 GFLOP/token x 2/3 = about 35 tokens/s, so 1M tokens (about 3,000 examples) is about 8 h per epoch, 2-3 epochs is 1-1.5 days of sustained load: **not recommended on this laptop (heat)**. A 135M model: about 150 tokens/s, about 2 h per epoch: feasible overnight in 2-3 hour slices. From scratch vci-xs (6.3M): measured 2,400-3,000 tokens/s, so 30M tokens is about 3 h, but on a few thousand rows it learns format and keywords only, not language understanding: expect it below BotPsy | about 3-6k tokens/s LoRA on 0.8B (estimate) so one epoch of 1M tokens is minutes; the whole stage including evaluation is about 1-3 GPU-hours |
| 2. Rejection-sampling FT (RFT) | sample 4-8 decisions per training prompt from the stage-1 model, keep the verified/label-correct ones, fine-tune again, 1-2 rounds (gains flatten after that) | held-out pass@1 up and pass@k not collapsing | inference-bound: 2,000 prompts x 8 samples is 16,000 generations of about 40 tokens with 300-token prompts; at 0.8B on CPU that is days; at 135M about 4-8 h | about 1-3 GPU-hours per round (estimate) |
| 3. RLVR (GRPO / Dr. GRPO style) | reward = the composite of `rlvr/rewards.ts` computed by the harness on routing prompts with checkable labels; drop all-equal groups (DAPO-style); controls: no-training baseline and random-reward run | gain survives both controls, held-out and a hand audit of 5% of rewarded outputs | **not realistic on CPU** for 0.8B (rollouts dominate); a 135M model is possible but slow (days) | about 5-15 GPU-hours for a 0.8B model with short rollouts and groups of 8 (estimate; split over several weekly free sessions) |

Rules that apply at every stage: train only on exported `train.*` files, tune only on `dev.*`, touch `heldout.*` and the evaluation set only to report; write
the dataset id, salt, evaluation fingerprint and exact commands in the run notes; one heavy job at a time, with the machine cooled between slices; no GPU
rental or paid quota without the owner's approval; the literature caveat stands (RLVR mostly sharpens what the base can already do, so stage 1 quality decides
stage 3's ceiling).

## 7. Open items for the owner

1. Decide the label vocabulary and the response format for the router model (section 2, "Format alignment").
2. Turn on prompt-text storage in the recorder (a privacy decision: prompts contain user code; the exporter redacts, but the raw file holds the text).
3. Decide whether "own model" means a from-scratch model (needs the tokenizer rebuild and far more data than exists) or a fine-tuned small base (recommended).
4. Provide hand-written refusal and ambiguity examples, and approve a larger held-out set.
5. Approve any GPU session. Nothing in this package requires one to be started.
