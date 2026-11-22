# Target architecture and status against the master prompt

This is the architecture the work is converging on, and a plain status of every phase of the "MASTER SYSTEM REFINEMENT AND VCI BRAIN
DEVELOPMENT PROMPT". A phase is "done" only if code and a passing test exist in this repository. Everything else says what is missing.

## 1. Responsibilities (unchanged from the prompt, with what exists)

```
user -> UNIVERSAL-HARNESS (UI, workspace, permissions, verification, final authority)
          |
          +-- Router (packages/server/src/router): connection ladder, availability states, quota, spend limits, handoff    [exists]
          |      |
          |      +-- recommends-only input from VCI BRAIN (intent, level, ambiguity, named application)                       [model not accepted]
          |      +-- deterministic policy: eligibility, ranking, decision (vci_brain/integration/resolve.py + oracle.py)     [exists]
          |
          +-- ACP / adapters (packages/server/src/router/connect.ts and the ACP code) -> external coding applications        [exists, untouched]
          +-- OpenClaw Gateway (acpx, decision providers, failover, browser, DuckDuckGo, cron)                              [audited; not integrated]
          +-- Browser (packages/server/src/browser): omnibox, selection with redaction                                        [done, tested]
```

The VCI model never executes anything, never calculates quota, and its replies are validated (schema + offered candidates only) before
use. The rule-based router remains the fallback when the model is absent, rejected by the gate, or its reply is invalid.

## 2. How VCI BRAIN reaches OpenClaw

As a decision provider plugin (contract V2), with the model in a persistent local subprocess (design in `EXISTING_OPENCLAW_AUDIT.md`
section 4). Not built: it needs the OpenClaw workspace installed and built, and a model that has passed the gate. The inference side
it will call is built: constrained decoding (`vci_brain/inference/constrained.py`) guarantees a well-formed reply, and
`resolve()` turns it into the final decision.

## 3. Status by phase

| Phase | Status | Evidence / gap |
|---|---|---|
| 0 Audit | Done for the harness, router, models, ACP, duplicates (`docs/vci-brain/EXISTING_*`). OpenClaw read at documentation level | `EXISTING_OPENCLAW_AUDIT.md` lists what was not read |
| 1 OpenClaw and ACP preservation | ACP code was not modified. No VCI/OpenClaw regression tests exist because nothing is integrated yet | |
| 2 Cleanup | Report only (`DUPLICATE_AND_UNUSED_CODE_REPORT.md`); nothing removed | no deletion was approved or proven safe |
| 3 Application and model discovery | Application catalog and connection ladder exist. Per-application model/provider/effort discovery is **not built** | |
| 4 Benchmark intelligence | **Not built.** Needs source-by-source research of each site's terms and interfaces; no scores are stored or invented | |
| 5 Application benchmarking | **Not built** (needs a task suite, disposable repos and a budget decision) | |
| 6 Routing and ranking | Deterministic router exists. Five-level tiers from measured evidence are not built; the current tiers are catalog data | |
| 7 Quota and fallback | Router quota states, reset-time parsing, spend limits, ledger, structured handoff exist (earlier phases). The error classifier was fixed (this session): sign-in and used-up-allowance phrasings are now recognised, with regression tests | `packages/server/tests/quota-routing.test.ts` |
| 8 Prompt generation and continuity | Handoff exists; the model's `brief` task is trained but not accepted | |
| 9 VCI data and model | Dataset v2 (verb x frame phrasings), route reply v2, trainer, evaluator, gate, constrained decoding, pretraining pipeline built. Pretraining (30M-token class) is **running**; control fine-tune and gate follow | `TRAINING_RESULTS.md`; this document is updated when it finishes |
| 10 Model evaluation | Evaluator with real decoding, baselines, security set, gate. Compared: majority baseline, current model. Not yet compared: vci-m/vci-l, 16k/32k vocabularies, longer contexts, quantised models (not run) | |
| 11 Omnibox and DuckDuckGo | **Done**, tested | `EXISTING_BROWSER_AUDIT.md` |
| 12 Element selection and payload | Existing selection, now redacted; validated untrusted payload built. Shadow DOM, iframes, crop not done | |
| 13 UI | Not done (no new panels for models, quota, benchmarks, fallback explanation) | |
| 14 Security and recovery tests | Partial: redaction tests, injection-invariance in the dataset, forged-marker test, constrained-output validity. No end-to-end recovery/duplicate-execution tests | |
| 15 End-to-end | Not done | |
| 16 Performance | Training throughput measured (about 1,300 to 1,800 tokens/s on this CPU with 6 threads). Inference latency of the trained model not yet measured | |
| 17 Final reports | This document, `TRAINING_RESULTS.md`, `MODEL.md`, `DATASET_CARD.md`. The eleven named final reports are **not** written because most of the work they report on has not been done | |

## 4. Targets in the prompt that this hardware cannot meet, and what was done instead

- 150M to 1B parameter candidates, 350M to 900M designs: not trainable on this CPU in a useful time (`TRAINING_COMPUTE_ESTIMATE.md`).
  The user chose "small, on this PC" at the start. vci-s (13.9M) is the working size; vci-m is the next candidate.
- "95% intent accuracy on held-out scenarios": the acceptance gate uses 90% exact match and 99% valid replies as initial thresholds.
  The two measured runs are far below (see `TRAINING_RESULTS.md`). If the targets are missed, the system keeps the rule-based router.
- Benchmark scraping and application benchmarking need permission, budget and time beyond this work and were not started.

## 5. What happens if the model never passes the gate

Nothing breaks: the harness continues to route by rules. The model is behind an acceptance gate and an inference flag by design, and
the evaluation compares it with the deterministic baseline, so a model that does not beat rules is simply not used.

## 6. How the pieces divide the work (checked against the code, 2026-11-15)

- **VCI BRAIN recommends; it never switches or executes.** Its output is task facts (intent, level, unclear, named application).
- **The router already owns switching.** `packages/server/src/router/models.ts`: the router picks a model for each prompt and the
  harness runs every tool. Order: (1) direct models the harness calls itself with real tool calls, (2) CLI agents in text-command mode
  (the agent only thinks, the harness runs the commands it writes), (3) last resort, a CLI agent doing the whole task with its own tools.
  A model that fails before saying anything (limit, busy, dropped connection) rests, and the next one takes the same step with the whole
  conversation (handoff). Model switching inside an agent exists where the agent offers it (`acp-brain.ts` `setModel`, OpenCode's server).
- **Connection ladder** (`connect.ts`): local HTTP server, headless CLI, ACP (not used while "harness-owned writes" is on, because over
  ACP the agent edits files with its own tools), interactive-only. Desktop apps without an API or CLI are unconnectable (no GUI automation).
- **Not built:** per-application model, provider and effort discovery for every app; the link from VCI facts into the router's level
  choice; the OpenClaw plugin and bridge.

## 7. Outcome feedback loop (new phase; not built)

The idea of marking each routed task +1 or -1 and improving the model is adopted in a safe form. The network's weights are NOT changed
after each task (one outcome is noisy, a crafted task could poison the model, and online updates forget earlier behaviour).

1. **Outcome ledger:** each routed task with its harness-verified result (build and tests pass or fail), the VCI facts, the policy decision,
   the application and model that ran, and the failure cause if any. Builds on `InvocationLedger`.
2. **Reliability scores (instant):** a +1 / -1 counter with decay per (application, model, task type), read by the deterministic policy
   when ranking candidates. Adapts at once; cannot corrupt the model.
3. **Triage:** a failure caused by the routing choice (wrong level or wrong application for the task) is fixable; a quota, outage, bad
   prompt or app bug is not a routing error and is left alone. Ambiguous cases are left out.
4. **Retraining (periodic, offline):** fixable cases enter the training set with corrected labels (by the reference policy or a person);
   a new model must pass the acceptance gate before it replaces the accepted one. This is the existing gate, now fed by real outcomes.
