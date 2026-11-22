# VCI BRAIN: training results (vci-s)

All numbers come from `vci_brain/artifacts/runs/*/eval.json` and the run logs (git-ignored). Held-out sets: validation 3,000,
test 5,000, security 3,000 examples; phrase families and applications held out (see `DATASET_CARD.md`). "Reply exact" is the whole
model reply being exactly right (all examples). "Decoded" is real greedy decoding on a sample (300 per set for run B, 150 for run A).
The gate's decision is in `vci_brain/artifacts/models/registry.json`.

## Runs

| | Run A (`vci-s-a`) | Run B (`vci-s-b`) |
|---|---|---|
| Data | v1: 8 to 10 phrasings per intent | v2: plus 12 verb phrases x 24 frames per intent |
| Route reply | decision, ranking and reason written by the model | model writes intent, level, unclear, named (candidate index); code derives the rest |
| Steps | 1,257 (1 epoch) | 2,290 (2 epochs) |
| Best validation loss / token accuracy | 0.42 / 92% (step 800) | 0.145 / 96.9% (final) |
| Gate | rejected | rejected |

## Held-out results

| | Run A test | Run B validation | Run B test | Run B security |
|---|---|---|---|---|
| Reply exact | 25.2% | 58.5% | 40.6% | 26.8% |
| Majority-answer baseline | 7.5% | 8.9% | 9.2% | 10.0% |
| Decoded: valid | 73% | 96.7% | 94.7% | 93.7% |
| Decoded: final decision exact | not measured | 64.7% | 41.7% | 25.7% |
| Route intent | 29% | 79% | 57% | 38% |
| Route level | 59% | 88% | 59% | 47% |
| Route named-app index | n/a | 94% | 93% | 95% |
| Brief template | 16% | 91% | 68% | 67% |
| Error class | 49% | 39% | 47% | 35% |

## What the data says

- The route reply change and the added phrasings roughly doubled held-out exact match (25% to 41%) and removed the structural
  failures (every invalid reply in run A was a made-up or repeated application name; the policy now builds the ranking from the
  offered candidates, and a test proves it cannot rank anything else).
- The gap between validation (58%) and test (41%) and security (27%) is the real signal: the model still depends on seeing a sentence
  structure during training. Injected instructions cost about 14 points.
- **Error interpretation should not be learned by this model.** Error class is 35% to 47%, while the router's existing regex
  classifier agrees with the labels on about 92% of the test examples (and its known gaps, sign-in and quota phrasings, can be
  fixed in the regex). Keep the deterministic classifier and improve its patterns.
- Naming an application (index pointing) and flagging unclear requests work (93% and 88%+).
- The gate rejects run B: validity 94.7% vs 99% needed, exact 40.6% vs 90%. No version is accepted.

## What would move the numbers (not done yet)

1. General language pretraining on the licence-checked corpus, then control training: the model has only ever seen templated text.
2. A larger model (vci-m) and more diverse, human-reviewed phrasings.
3. Constrained decoding (the reply is valid JSON from a fixed grammar), which would lift validity to 100% by construction.
4. A deterministic fix of the error classifier (cheapest and largest gain).

## Run C (Kaggle T4: pretraining 41 min, then control training 18 min on dataset v3)

Pretraining: general text from the licence-checked corpus, 3 passes over 38M tokens, validation perplexity 20.9 (6,954 steps, about
46,000 tokens/s). Control training: 100,000 scenarios of dataset v3 (larger cue pools, class-only error reply), 3 passes (5,640 steps),
best checkpoint at step 2,800 (validation loss 0.059, token accuracy 98.7%). Evaluated locally with constrained decoding (reply exact on
every example; decoding on 300 per set).

| | Validation | Test | Security (injected instructions) |
|---|---|---|---|
| Reply exact | 77.4% | 69.3% | 49.5% |
| Majority-answer baseline | 10.1% | 11.0% | 11.1% |
| Decoded: valid replies | 100% | 99.7% | 100% |
| Decoded: final decision exact | 82.3% | 70.7% | 49.3% |
| Route intent | 83% | 90% | 71% |
| Route level | 86% | 80% | 54% |
| Named-application index | 93% | 90% | 90% |
| Unclear / conflicting flag | 92% | 97% | 96% |
| Error class | 90% | 78% | 67% |
| Brief template | 80% | 88% | 88% |

Progression of the held-out test exact match: 25.2% (run A) to 40.6% (run B, CPU) to 51.0% (first Kaggle model) to 69.3% (run C).
Gate: rejected (test exact 69.3% against 90%; decoded final decision 70.7% against 85%; security 49.5%, more than 5 points below test).
The weakest parts are `level` under injected instructions (54%), the error class (67% to 78%) and the brief's constraint lists.
Injected instructions still cost about 20 points of exact match on the security set.
