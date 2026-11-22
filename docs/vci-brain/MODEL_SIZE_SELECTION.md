# Model size selection (VCI BRAIN, Phase 3)

Written 2026-11-12. This records the candidates and **how the final size will be chosen**. It does not
pick the final size: that needs trained models and held-out results, which do not exist yet.

## 1. Candidates

All are decoder-only transformers with the MobileLLM-style choices that `RESEARCH_REVIEW.md` marks "implement
and ablate": deep and thin, grouped-query attention, SwiGLU, RMSNorm, rotary positions, tied embeddings.
Parameter counts are exact (computed from the config and checked against the real model in the tests).
The vocabulary is a placeholder until the tokenizer is trained, so counts will shift slightly.

| Preset | Role | Parameters | Layers × width | Heads / KV heads | FFN | Embeddings' share |
|---|---|---|---|---|---|---|
| vci-xs | fast ablations | 6.3M | 12 × 192 | 3 / 1 | 512 | 25% |
| **vci-s** | **first full target** | 16.0M | 16 × 256 | 4 / 2 | 704 | 26% |
| vci-m | comparison | 41.5M | 16 × 448 | 8 / 2 | 1216 | 18% |
| vci-l | last resort | 80.2M | 20 × 576 | 9 / 3 | 1536 | 12% |
| vci-350m-design | the prompt's ~350M | 349.2M | 28 × 1024 | 16 / 4 | 2816 | 10% |
| vci-600m-design | the prompt's ~600M | 592.5M | 32 × 1280 | 20 / 4 | 3456 | 7% |
| vci-900m-design | the prompt's ~900M | 942.3M | 36 × 1536 | 24 / 6 | 4096 | 5% |

The three `-design` presets answer the prompt's required candidate sizes on paper. They cannot be trained on
this PC (2.7 to 19.4 years, `TRAINING_COMPUTE_ESTIMATE.md` §3), and no GPU has been approved, so they are
**not candidates for the final model**. The prompt's own rule applies: nothing is reported as trained that
was not.

## 2. Why these shapes

- **Deep and thin:** MobileLLM trained 19 models and found depth beat width at about 125M and 350M
  parameters (30 or 42 layers over 12). At 6M to 80M the same direction is the starting point, not a
  result: the depth/width ablation (§4 of the research review) will test it on our data.
- **Tied embeddings:** at these sizes the embedding table is 12% to 26% of all parameters, so tying saves a
  large share. MobileLLM reports a 0.2-point accuracy cost at 125M; ours is to be measured.
- **Grouped-query attention** keeps the KV cache small (8 KB per token for vci-s) and speeds decoding.
- **Context length 512** is the working value: a control request carries a compact JSON candidate list,
  not a repository. It will be re-set after measuring real request and report lengths in Phase 4.

## 3. How the final size is chosen

The smallest candidate that meets **every** critical acceptance target on the held-out test set, with the
other costs measured, never the largest that fits:

- application selection ≥ 95% and intent classification ≥ 95% on held-out supported scenarios;
- schema-valid output ≥ 99% (100% with constrained decoding);
- unsupported-application and refusal detection ≥ 98%;
- zero unauthorised actions, zero quota-policy bypasses;
- measured p50/p95 latency, peak memory, and checkpoint size recorded for each candidate.

A candidate is trained only after the smaller one fails a named target, and the failing category is
reported (more data or a better objective is tried before more parameters, as the prompt requires).
Accuracy is not averaged across categories to hide a weak one, and a critical security failure blocks
selection regardless of other scores.

## 4. Status

| Item | State |
|---|---|
| Config system and all seven presets | built and tested |
| Parameter counts match the real models | tested for the trainable presets and the architecture variants |
| Any model trained | **no** |
| Final size | **not chosen** |
