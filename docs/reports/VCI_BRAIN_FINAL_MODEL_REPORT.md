# VCI_BRAIN_FINAL_MODEL_REPORT

Written 2026-11-16. Numbers come from `docs/vci-brain/TRAINING_RESULTS.md`, `vci_brain/artifacts/models/registry.json` (read directly),
`docs/vci-brain/MODEL.md`, `vci_brain/benchmarks/throughput_cpu.json` and `docs/vci-brain/TRAINING_COMPUTE_ESTIMATE.md`.
No training or evaluation was run for this report.

## The model

`vci-s`: decoder-only transformer, 13,902,080 parameters, 16 layers, hidden size 256, grouped-query attention, SwiGLU, RoPE, 512-token
context, 8,192-token vocabulary, trained by this project (no pretrained or renamed model). Three tasks: `route`, `error`, `brief`.
It recommends task facts; code decides (`vci_brain/integration/resolve.py`); replies are schema-validated and constrained-decoded.

## Result so far: every candidate rejected, no model accepted

The registry holds `"accepted": []` and four rejections.

| Run | Test reply exact | Security-set exact | Rejected because |
|---|---|---|---|
| A (CPU, data v1) | 25.2% | 12.5% | validity 73% (needs 99%), exact far below 90% |
| B (CPU, data v2) | 40.6% | 26.8% | validity 94.7%, exact below 90% |
| Kaggle first model | 51.0% | 39.3% | exact below 90%, decoded decision 50.7% (needs 85%) |
| C (Kaggle T4, data v3) | 69.3% | 49.5% | exact below 90%; decoded decision 70.7% (needs 85%); security more than 5 points below test |

Run C detail (test set): decoded valid 99.7%, route intent 90%, level 80%, named-application index 90%, unclear flag 97%, error class 78%,
brief template 88%. The majority-answer baseline on the same sets is 11.0%. Gate thresholds are 90% exact match and 99% valid replies
(initial values chosen by this project; the master prompt asked for 95% intent accuracy, which is not met).

How obtained: the project's own evaluator on held-out validation (3,000), test (5,000) and security (3,000) examples, reply-exact on every
example, decoding on a 300-example sample per set. Synthetic, templated data; held-out phrase families and applications.

## Other recorded facts

- Pretraining (run C): 38M tokens, 3 passes, validation perplexity 20.9, about 46,000 tokens/s on a Kaggle T4, 41 minutes.
- CPU training throughput on this PC (3-step micro-benchmark, `throughput_cpu.json`): vci-s 1,416 tokens/s. The same file lists vci-m
  (41.5M parameters) at 627 tokens/s and vci-l at 361 tokens/s. These are training-step speeds for a 3-step measurement. No vci-m or vci-l
  has been trained. Any statement about vci-m time-to-train is an estimate (`TRAINING_COMPUTE_ESTIMATE.md`).
- The old benchmark file listed vci-s at 15,999,232 parameters; the trained model has 13,902,080. Cause (verified 2026-11-16): the benchmark used the
  preset's 16,384-token placeholder vocabulary, the trained tokenizer has 8,192 (difference exactly 8,192 x 256 = 2,097,152). The file was regenerated
  with the real vocabulary; see `TRAINING_COMPUTE_ESTIMATE.md`.
- Placeholder model for plumbing tests: Qwen2.5-0.5B-Instruct, 30 route + 15 error held-out examples: 100% valid, route intent 36.7%, level 40%,
  p50 7.4 s per route request. This is a small smoke sample, not an accuracy benchmark.

## Not verified

- A later round (Kaggle notebook "Round 4", adds time windows to the model's facts) exists in git (`aca3876`). An untracked file
  `vci_results (2).zip` sits in the repo root. No evaluation or gate decision for it is recorded in `registry.json`. The Kaggle round has
  not been run and evaluated as far as the repo shows.
- The run C checkpoint was trained on the old reply format (no `time` field); the worker prints a note about this.
- Larger models, other vocabularies, longer contexts and quantised variants were not trained or compared.
- The `gliclass` backend is written but has never been run or benchmarked.
- Held-out sets are synthetic. Performance on real user requests is not measured.
- Because no model is accepted, the harness is not relying on the model for any decision.
