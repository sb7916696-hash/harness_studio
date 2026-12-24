# VCI BRAIN integration plan (Phase 0/1 output)

Written 2026-11-12 on branch `vci-brain-audit` (from commit `9d8425b`). It rests on the four audit
reports beside it. It states what can be built, what cannot be built on this PC, and the decisions
needed before Phase 2 onward.

## 1. Decisions needed before going further

**Q1. Which repository or branch holds OpenClaw, VCI and the "three ACP phases"?**
This checkout has none of them (audit §1). Without an answer, VCI BRAIN will be defined against what
exists: the router's own data (`Connection`, model pool, rests, limits, rejections) and the ACP code
in `acp.ts` / `acp-brain.ts`. "OpenClaw integration" then becomes a new, separate piece of work, and
the model's output schemas would be mine, not an existing capability schema.

**Q2. How will the model be trained? This PC cannot train the sizes in the prompt.**
**Answered 2026-11-12: option A, a small model trained on this PC. No GPU will be rented.** The
350M/600M/900M designs remain on paper only (`MODEL_SIZE_SELECTION.md`).

Measured on this PC on 2026-11-12: Intel Core 5 210H (8 cores), 15.7 GB RAM, **no GPU**, CPU-only
PyTorch 2.14. fp32 matmul reaches 272 GFLOPS; a 6.8M-parameter transformer trains at about
4,000 tokens per second (166 effective GFLOPS). A benchmark that included a bf16 matmul did not finish in
4 minutes, while fp32 matmul and a full training step each ran in seconds. bf16 is the likely cause (I did
not isolate it), so mixed-precision training should be assumed unavailable here until tested alone.

From `scripts/vci-compute-estimate.py` (training FLOPs ≈ 6 × parameters × tokens; the sizes are
sketches, not final designs):

| Candidate | Parameters | Tokens | Time on this PC | Training RAM (before activations) |
|---|---|---|---|---|
| ~350M | 349M | 20 per parameter (7B) | **2.8 years** | 5.6 GB |
| ~350M | 349M | 1B | 146 days | 5.6 GB |
| ~600M | 593M | 20 per parameter (12B) | **8.1 years** | 9.5 GB |
| ~600M | 593M | 1B | 248 days | 9.5 GB |
| ~900M | 942M | 20 per parameter (19B) | **20 years** | 15.1 GB: does not fit |
| ~900M | 942M | 1B | 395 days | 15.1 GB: does not fit |
| 42M sketch | 42.2M | 1B | **18 days** | 0.7 GB |
| 81M sketch | 81.3M | 1B | **34 days** | 1.3 GB |

So the three required candidates (350M, 600M, 900M) can be designed, counted and unit-tested here,
but **none can be trained here to a useful token count**. Options, with their costs:

| Option | What it means | Cost |
|---|---|---|
| A. Smaller model on this PC | Final size in the 40–80M range, up to 1B tokens | 18–34 days of continuous CPU time per run; no GPU spend. Honest limit: the 350M–900M ablations in the prompt would be replaced by smaller ones (for example 20M, 42M, 81M). |
| B. Rented GPU for the large candidates | The training code runs unchanged on a rented machine | Spending money. A rented GPU service is reachable from this session, but **I will not rent anything without your explicit approval and a quote**. |
| C. Both | Develop and ablate small on this PC, train the chosen size on a GPU | Same approval needed for the GPU part |

The prompt's own rules apply either way: no fabricated training progress, no partly trained model
called production-ready, and the model size is chosen by held-out accuracy, not preselected. A model
under about 100M parameters trained on programmatically generated, deterministically labelled data
can plausibly learn the structured decisions in the prompt. Whether it meets the 95% targets is
exactly what the evaluation would show; I am not predicting it.

**Q3. Rename scope (Harness-Studio → Harness-Studio).** `AGENTS.md` says the internal names stay
(`HarnessStudio` keyring service, `.harness/`, `HARNESS_*`, `@harness-studio/*`), because changing them
orphans saved keys and sessions. Occurrences of the user-visible name `Harness-Studio` today:

| Area | Files / hits |
|---|---|
| `packages/server/src` | 29 / 166 |
| `packages/harness/src` | 19 / 33 |
| `packages/web/src` | 7 / 15 |
| `packages/providers/src`, `packages/shared/src` | 2 / 2, 1 / 2 |
| `docs` | 11 / 95 |
| `scripts` | 4 / 15 |
| root | `AGENTS.md`, `CHANGELOG.md`, `README.md`, `THIRD_PARTY_NOTICES.md`, `report.md`, `package.json`, `start-thevel.vbs` |

Proposal: all **new** documents use Harness-Studio (done here); a separate, approved change
renames the user-visible strings, the launcher and the shared `APP_NAME` constant, and keeps every
internal identifier. I have not done that rename.

**Q4. Approve cleanups?** The duplicate report lists 9 unused functions and 5 duplicated pieces.
None is removed. Nothing in the VCI work depends on removing them.

## 2. What the audit says about fit

- The router already has the right boundary: it recommends, and the harness runs every tool under
  permissions. VCI BRAIN would sit **inside** that boundary as a source of recommendations.
- The prompt-template design the prompt asks for (§13) already exists: deterministic templates
  (`brief.ts`, `cli-text.ts`) filled from the user's words. VCI BRAIN would fill fields, not write prompts.
- The runtime data VCI BRAIN needs (§4 of the architecture audit) is all available as structured data.
- The weak spot is real: scoring is hand-written (`FIT`, `tierOf` by model name, regex difficulty), and
  there is no stored set of correct decisions. A learned controller can help there, but the
  **labelled scenarios must be generated** (no existing data), and the baseline for comparison
  is the current deterministic router measured on those same scenarios.
- There is no in-process model host anywhere. A local inference service (Python, PyTorch) is new and
  is called over loopback HTTP from the router; it adds no ACP, session or adapter code.

## 3. Where VCI BRAIN plugs in (no new protocol, no duplicate subsystem)

```
user prompt → ModelRouter.run
   isConversation / ratePrompt / taskKind         ← today: rules.  VCI BRAIN: intent_result (optional, behind a flag)
   rank(level) → candidates + rejections          ← deterministic: builds the ONLY allowed candidates
   VCI BRAIN: application_ranking over THOSE candidates (cannot add one)   ← new
   open(candidate) via the existing transports   ← unchanged (ACP, OpenCode server, MCP, headless, PTY)
   availability / limits / rests                  ← deterministic, unchanged: the model cannot bypass them
```

Input to the model per request: compact JSON built from `Connections.view()`, the candidate list,
rests with `basis`, limits and rejections. Output: JSON checked against a schema, produced with
constrained decoding, then validated again by deterministic code. If the service is down, slow, or
returns an invalid or unsafe decision, the router falls back to today's behavior with no change.

## 4. Revised phase plan with feasibility on this PC

| Phase | Work | Runs on this PC? |
|---|---|---|
| 0 | Audit, baseline, branch | **Done** (these reports) |
| 1 | Cleanup plan | **Done** as a report; no code removed pending Q4 |
| 2 | Research review (the 8 sources named, plus tool use and distillation) | Yes: web research and writing; published results kept apart from measured ones |
| 3 | Compute and sizing | **Largely done** (§1); finalised once Q2 is answered |
| 4 | Dataset and tokenizer | Yes: scenario generator from the real schemas, diversity and leakage checks, a small BPE vs Unigram comparison. The general-English pretraining corpus is the hard part: sourcing and licensing real text for even 1B tokens needs your approval of sources, and I will not scrape unlicensed text |
| 5 | Transformer from random init | Yes: PyTorch model code, config system, parameter counting, unit tests |
| 6 | Pretraining | Only at the small scale in option A (or on rented GPU, option B/C) |
| 7 | Domain and instruction training | Same as 6 |
| 8 | Evaluation and size comparison | Yes, at the sizes actually trained |
| 9 | Inference service, quantisation | Yes; GGUF/ONNX export is attempted only if verified to support the architecture |
| 10 | Router integration | Yes, behind a flag, with fallback |
| 11 | ACP regression | Yes: the existing suites (121 / 288 / 313 / 66) must stay green |
| 12 | Security and recovery | Yes |
| 13 | Final report | Yes |

## 5. Branch, recovery and baseline

- Branch `vci-brain-audit` from `9d8425b`. The tree was clean; nothing of the user's was uncommitted.
- Baseline before any VCI change: build, typecheck and lint pass; providers 121, harness 288, server 313,
  security 66 all pass.
- Added so far: three folders/files (`docs/vci-brain/`, `scripts/audit-unused-exports.cjs`,
  `scripts/vci-compute-estimate.py`). No source file was modified.

## 6. Risks and honest expectations

- **Compute is the binding constraint**, not code. Writing the architecture, tokenizer, data pipeline
  and evaluation is straightforward; training the prompt's candidate sizes is not possible here.
- **Data quality decides the result.** Programmatic scenarios with deterministic labels are the core;
  template repetition is the main risk, so diversity and near-duplicate rates are measured and reported.
- **The deterministic router may already be hard to beat** on the decisions it handles with rules. The
  comparison is mandatory and its result will be reported even if VCI BRAIN does not win.
- **No claim of OpenClaw support** until an OpenClaw integration exists and passes a task-execution test.

## 7. What I will do next, if you answer

- Q2 answered (A, B or C) → finalise `MODEL_SIZE_SELECTION.md` and `TRAINING_COMPUTE_ESTIMATE.md`, then
  Phase 2 (`RESEARCH_REVIEW.md`).
- Q1 answered → adjust §3 to the real schemas and ACP layers you meant.
- Q3/Q4 answered → do the rename and the approved cleanups as separate commits with the full test suite.

## 8. Status (2026-11-13)

| Phase | State |
|---|---|
| 0 Audit and baseline | done |
| 1 Cleanup plan | done as a report; nothing removed |
| 2 Research review | done (`RESEARCH_REVIEW.md`) |
| 3 Compute and sizing | done for this PC (`TRAINING_COMPUTE_ESTIMATE.md`, `MODEL_SIZE_SELECTION.md`) |
| 4 General data | downloaded, cleaned and audited: 1,110,820 documents, 4.53 G characters (`DATA_LICENSES.md`, `DATA_QUALITY_REPORT.md`) |
| 4 Tokenizer | BPE 8,192 v0, provisional (`TOKENIZER_REPORT.md`) |
| 4 **VCI-specific data** (scenario generator, adversarial set, `DATASET_CARD.md`) | **not started: next** |
| 5 Transformer from random initialisation | built and tested (`vci_brain/model`) |
| 6 to 13 | not started (no model trained) |

Open decisions that the next step settles: the control format's JSON schemas (lowercase labels, per the tokenizer finding), and the
context length (512 may be too small; see `TOKENIZER_REPORT.md` section 3).
