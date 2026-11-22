# MODEL_BENCHMARK_REPORT

Written 2026-11-16 from `docs/prompts/model-benchmarking.md`, `docs/vci-brain/PLACEHOLDER_MODEL_SELECTION.md`,
`docs/vci-brain/TRAINING_RESULTS.md`, `vci_brain/benchmarks/placeholder_smoke.md`, and a search of the repo. Nothing was run.

## Status in one line

There is no model benchmark database in the repo. No external benchmark site has been scraped and no application has been benchmarked
against a task suite. Both are being built by other agents right now; this report does not describe their results.

## What exists

- A written specification of the intended benchmarking (`docs/prompts/model-benchmarking.md`): list models first, free before paid,
  score without spending tokens, one tiny test per quota group, daily test budget, re-list every 15 minutes. It is a prompt/spec, not code.
  It names a `model-benchmarks.json` priors file; **that file does not exist in the repo**.
- Per-model facts the router already uses without benchmarking: tier from the model name, context window, tool support, price when the
  provider lists it (`model-pool.ts`, `router/models.ts`). These are catalog data, not measured quality.
- Device inventory with a coding-suitability score and a stated confidence (`DEVICE_MODEL_INVENTORY.md`). The score is a rule of thumb
  (name, size, tool calling, fit), not a benchmark.
- Evaluation of the routing model itself (not of coding models): see `VCI_BRAIN_FINAL_MODEL_REPORT.md`. The only multi-model comparison
  that was run is the Qwen2.5-0.5B placeholder smoke test (30 route + 15 error held-out examples) against the trained model's recorded numbers,
  and it was a plumbing check, not a ranking.

## Not verified or not built

- No coding-quality scores for any model or application. None are stored, and none were invented.
- No scraping of public benchmark sites; their terms and interfaces were not reviewed in this repo.
- No application-level benchmark (model plus CLI together).
- Baselines other than "majority answer" and the rule-based router were not compared for the routing model.
