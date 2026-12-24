# Cleanup audit (Phase 3): candidates only, nothing deleted

Audited 2026-11-22 on branch `recovery/stabilise` (HEAD `7b35a87`, baseline `f6ed2a2`).
**No file was deleted, moved or changed by this audit.** The only repo edit made during the surrounding
work is unrelated to cleanup and is listed in `SECURITY_VERIFICATION.md` (a duplicated import line in a test).
`D:\recovery` was only read (listing and `tar -tzf`), never written.

## 1. Method and limits

For each candidate: `git ls-files` (tracked?), `git grep -I` over the whole tracked tree except `package-lock.json`
(source, tests, scripts, `package.json`, docs, configs), a look for dynamic loading (glob/readdir/plugin discovery
by name), the contents of the file, and `.gitignore`. Limits, stated plainly:

- `git grep` sees tracked files only. Untracked files that other agents are adding in parallel (several `??` files existed
  during the audit) were not searched for references.
- A reference inside docs counts as "referenced", but I list doc-only references separately because a doc mention does not
  make a file part of the runtime.
- Nothing here was verified by actually removing the file and running the suites. Every proposal therefore needs the
  coordinator's own check (section 8) before it is performed, one item at a time.
- The deletion rule (all of: inside repo; not recovery evidence; not on an active runtime path; not imported or referenced;
  not dynamically registered; not needed by build/tests/install/deploy; not the only copy of required data; breaks no
  documented capability) is applied literally. Where any part is uncertain the action is RETAIN.

Legend for the table columns: **Trk** tracked in git; **Imp** imported/required by code; **Dyn** loaded or registered
dynamically; **Cmd** used by a script or `package.json` command; **Tst** a test depends on it; **Doc** docs refer to it;
**Data** holds user data or recovery evidence.

## 2. Summary of proposals

| Proposal | Items |
|---|---|
| **PROPOSE DELETE (low risk, evidence below)** | `packages/server/tests/head.tmp`, `packages/server/tests/tail.tmp`, `fix-test-4.mjs` |
| **PROPOSE DELETE after one extra check** | `packages/providers/src/adapters/mock.ts.removed` (it is the only parked copy, see 3.5: save a copy outside the repo first and confirm `packages/test-support/src/index.ts` is the accepted home), `packages/server/probe.out` (generated output; remove together with `zz-probe.test.ts`), `vci_brain/inference/vci_brain/` (duplicate nested test, identical to `vci_brain/tests/unit/test_worker_real.py`) |
| **PROPOSE MOVE, not delete** | `b1.py`, `b2.py` (to `scripts/` or `vci_brain/scripts/`; they are CPU benchmarks for the custom model) |
| **RETAIN (default)** | everything else, including `SETUP-COPY.md`, `report.md`, `start-thevel.vbs`, all of `vci_brain/`, `kaggle/`, `.openclaw-harness-state/`, `node_modules/`, `dist/`, `.pytest_cache/` |

## 3. Individually inspected files

### 3.1 `b1.py` (root, file, 436 bytes)

- Purpose: prints `import torch` time and a 1024x1024 fp32 matmul GFLOPS figure. A CPU speed probe.
- Trk yes. Imp no. Dyn no. Cmd no (`git grep "b1\.py"` finds nothing except this audit). Tst no. Doc no (only `RECOVERY_REPORT.md` says "harmless").
- Data: no user data. It is a by-product of sizing the custom VCI Transformer (`docs/vci-brain/TRAINING_COMPUTE_ESTIMATE.md`, `scripts/vci-compute-estimate.py`), so it is evidence for a decision that is still open.
- Why unnecessary: no runtime or build use; root clutter.
- Action: **RETAIN for now; proposed MOVE** to `vci_brain/scripts/`. Not a deletion candidate while the BotPsy-0.8B vs custom-model decision is unresolved (it is the only recorded method of the throughput probe).

### 3.2 `b2.py` (root, file, 1,309 bytes)

- Purpose: trains a toy 6-layer, d=256 decoder for 5 steps and prints tokens/s and effective GFLOPS (feeds the training-time estimate).
- Same findings as 3.1: tracked, unreferenced, no test, no command. Uses `torch` only.
- Why unnecessary: nothing calls it. It measures the custom model architecture, which BotPsy-0.8B is meant to replace.
- Action: **RETAIN; proposed MOVE** with `b1.py`. Re-assess for deletion only after BotPsy acceptance passes.

### 3.3 `fix-test-4.mjs` (root, file, 1,801 bytes)

- Purpose: a one-shot patch script. It does `import { patch } from "./patchlib.mjs"` and rewrites two tests
  (`packages/harness/tests/real-world-regressions.test.ts` and `packages/server/tests/queue-and-folders.test.ts`).
- `./patchlib.mjs` does **not exist** in the repo (checked), so the script cannot run at all.
- The patch is already applied: `beat.txt` (the replacement text) occurs twice in `real-world-regressions.test.ts`.
- Trk yes. Imp no. Dyn no. Cmd no. Tst no. Doc no. Data no.
- Why unnecessary: dead, broken, and already applied; it only mutates test files by string match, so running it again could not help.
- Action: **PROPOSE DELETE.** All eight conditions hold. (Residual risk: none for build/tests; if the original `patchlib.mjs` ever surfaces in `D:\recovery`, nothing here would need it.)

### 3.4 `SETUP-COPY.md` (root, file, 1,394 bytes)

- Purpose: instructions for a second copy of the harness "made for use with other projects" (port 4848, separate `HARNESS_DATA_DIR`, double-click `start-thevel.vbs`).
- Trk yes. Imp no. Dyn no. Cmd no. Tst no. Doc: referenced by nothing (`git grep "SETUP-COPY"` finds only RECOVERY_REPORT.md).
- Content is partly valid and partly stale: the port and data-dir advice matches `HARNESS_PORT` and `HARNESS_DATA_DIR`, but it says the copy lacks `vci_brain`, which no longer describes this repo.
- Data: no, but it is the only place the two-instance advice is written down.
- Action: **RETAIN.** The "only copy of required data" condition is not clearly met, so it fails the deletion rule. Better: fold the port and data-dir paragraph into `README.md` or `docs/config.md` later, then reconsider.

### 3.5 `packages/providers/src/adapters/mock.ts.removed` (file, 4,653 bytes)

- Purpose: the old in-package `MockAdapter`. `RECOVERY_REPORT.md` 4.4 says the mock now lives in `packages/test-support` and this was parked.
- Trk yes. Imp no (the `.removed` suffix means no resolver loads it; `git grep "mock\.ts\.removed"` finds nothing; no `adapters/mock` import exists in `packages/*/src`). Dyn no. Cmd no.
- Tst no: tests use `MockProvider` from `@harness-studio/test-support`. The first 150 lines of `test-support/src/index.ts` differ from this file only by a class header, the provider id (`"mock"`), and a `testRegistry()` helper, so the live copy is a superset.
- AGENTS.md rule: "Their stand-in provider lives in `packages/test-support`, which only tests may import; nothing in the app may depend on it". Keeping a mock inside `packages/providers/src/adapters/` contradicts it.
- Doc: `RECOVERY_REPORT.md` section 4.4 mentions it. Checked: `D:\recovery\stale` holds no `mock*` file, so this tracked `.removed` file is currently the only parked copy of the old adapter (git history is lost).
- Action: **PROPOSE DELETE after one check**: confirm `packages/test-support/src/index.ts` is the accepted home and that the build output of `packages/providers` has no `mock.js` that something requires. Because the git history is lost and `D:\recovery\stale` may not contain it, the safest sequence is: copy it into `D:\recovery\stale` first (the coordinator, not this audit), then delete.

### 3.6 `report.md` (root, file, 29,381 bytes)

- Purpose: "Harness-Studio: the real report", written 2026-11-07, built from the user's `harness.db` sessions and the project folder on disk. A dated, honest status report.
- Trk yes. Imp no. Cmd no. Tst no.
- Doc: listed as a root file in `docs/vci-brain/VCI_BRAIN_INTEGRATION_PLAN.md` line 66; `docs/vci-brain/DUPLICATE_AND_UNUSED_CODE_REPORT.md` mentions it as a stray tracked item.
- Data: **yes**: it quotes the user's session history and measured token numbers (a historical record, not reproducible from the repo).
- Action: **RETAIN.** Candidate for a later move to `docs/reports/` (that directory exists); a move is not part of this audit.

### 3.7 Other root files

| Path | Kind | Trk | Referenced by | Action |
|---|---|---|---|---|
| `start-thevel.vbs` | file | yes | `docs/engineering/PART1_HARNESS.md`, `docs/VERIFICATION_REPORT.md`, `SETUP-COPY.md`; double-click launcher for `scripts/start.mjs --background` | RETAIN (documented capability) |
| `THIRD_PARTY_NOTICES.md`, `CHANGELOG.md`, `README.md`, `AGENTS.md` | files | yes | loaded as context or legal notices | RETAIN |
| `RECOVERY_REPORT.md` | file | yes (commit `7b35a87`) | recovery evidence | RETAIN |
| `eslint.config.mjs`, `tsconfig.base.json`, `package.json`, `package-lock.json`, `vitest.config.security.ts` | config | yes | build/lint/test | RETAIN |
| `.claude/launch.json` | config | yes | dev-server launch config for the desktop app | RETAIN |
| `.gitignore` | file | yes | n/a | RETAIN |

## 4. `vci_brain/` submodule classification

Import graph checked with `grep` on `from vci_brain.*`. Direction recorded in the task: BotPsy-0.8B replaces the custom
Transformer. **No training-related removal is proposed until BotPsy integration passes acceptance.** Run C weights and logs
in `vci_brain/artifacts/runs/kaggle-c` are recovery/training evidence and are kept regardless.

| Submodule | Role | Class | Used by | Action |
|---|---|---|---|---|
| `integration/` (`schemas.py`, `resolve.py`, `corroboration.py`, `schemas/*.schema.json`) | JSON schemas and decision resolution for the OpenClaw `vci-router` plugin; worker reply shapes | **Needed**: JSON schemas + OpenClaw integration + worker comms | `inference/worker.py`, `openclaw-plugin/vci-router`, tests | RETAIN |
| `inference/worker.py`, `inference/constrained.py`, `inference/backends/{base,fake,hf_llm,gliclass_backend,prompts}.py` | stdio JSON-lines worker, backends `fake` / `hf-llm` / `gliclass`, constrained decoding | **Needed**: worker comms, routing context, plugin interface | `scripts/check_plugin_worker.mjs`, `scripts/live_brain_check.ts`, server `openclaw/*` | RETAIN |
| `inference/backends/vci.py` | backend that loads the custom checkpoint | **Training/custom-model dependent** (imports `model`, `tokenizer`, `training.train`) | worker backend registry | RETAIN until BotPsy acceptance; then re-evaluate |
| `scenario/` (`generator.py`, `oracle.py`, `render.py`, `build_dataset.py`, `vocab*.py`, `baseline_classify.mjs`) | scenario generation and oracle labels for decision evaluation | **Needed**: scenario generation + evaluation + regression tests. `build_dataset.py` imports the tokenizer lazily (line 192) | `evaluation/`, tests, RECOVERY_REPORT regeneration step | RETAIN |
| `evaluation/` (`evaluate.py`, `gate.py`, `routing_accuracy.py`, `benchmark_backends.py`, `diagnose.py`) | acceptance gate and routing accuracy | **Needed** (evaluation). Note `evaluate.py` and `diagnose.py` import custom `model`/`tokenizer`; `gate.py`, `routing_accuracy.py`, `benchmark_backends.py` are backend-agnostic | tests, BotPsy acceptance will reuse the gate | RETAIN |
| `benchmarks/` (`placeholder_smoke.{json,md}`, `throughput_cpu.json`) | measured results of candidate backends and CPU throughput | evidence of measurements | `docs/vci-brain/PLACEHOLDER_MODEL_SELECTION.md` | RETAIN |
| `data/collection/`, `data/cleaning/` | corpus download and cleaning for pretraining | **Custom-model training only** (plus `blue_oak.json` missing) | `tests/unit/test_cleaning.py`, `test_audit.py` | RETAIN (not before BotPsy acceptance; cleaning tests are live) |
| `tokenizer/` | custom tokenizer train/compare/protocol seed | **Custom-model training only** | `inference/backends/vci.py`, `scenario/build_dataset.py`, tests | RETAIN |
| `model/` (`transformer.py`, `attention.py`, `embeddings.py`, `feed_forward.py`, `normalization.py`, `serialization.py`) | custom decoder-only Transformer | **Custom-model training only** | `training/`, `evaluation/{evaluate,diagnose}`, `inference/backends/vci.py`, `scripts/benchmark_throughput.py`, `test_model.py`, `test_sampler.py` | RETAIN until BotPsy acceptance |
| `training/` (`train.py`, `pretrain.py`, `data.py`) | from-scratch training loops | **Custom-model training only** | `evaluation/*`, Kaggle bundle scripts | RETAIN until BotPsy acceptance |
| `config/model_config.py` | `ModelConfig`, presets | custom model | `model/`, `training/` | RETAIN |
| `scripts/benchmark_throughput.py` | CPU throughput benchmark | custom model | doc evidence | RETAIN |
| `tests/unit/*` (16 files) | regression tests | needed | `python -m pytest vci_brain/tests` | RETAIN |
| `artifacts/runs/kaggle-b`, `kaggle-c` (107 MB, ignored) | **run C weights, logs, run B** | **Training evidence, not reproducible** | `vci_brain/inference/backends/vci.py` default path; `D:\recovery\sources\vci_results_runC.zip` is the second copy | **RETAIN. Never delete.** |
| `inference/vci_brain/tests/unit/test_worker_real.py` | stray nested directory, byte-identical to `vci_brain/tests/unit/test_worker_real.py` | accidental path-collision duplicate | nothing imports it; it is an accidental path collision | **PROPOSE DELETE** after confirming identical (diff was identical on 2026-11-22) and that `pytest` rootdir config does not rely on it; the directory `vci_brain/inference/vci_brain/` would then be empty |

## 5. Generated, runtime, and environment items (all RETAIN)

| Path | Tracked | Why kept |
|---|---|---|
| `node_modules/`, `packages/*/node_modules/` | no (ignored) | needed to run tests and builds; restoring needs `npm install`, which is forbidden here |
| `packages/*/dist/` | no (ignored) | required by `test:security` (tests import the built packages); stale or not, it is the only built copy |
| `.pytest_cache/` | no (ignored) | harmless cache, but needless to remove; deleting gains nothing |
| `.openclaw-harness-state/` (16 KB: `gateway.*.log`, `openclaw.json`) | no (ignored) | runtime state; contains the gateway token per `.gitignore` comment, must never be committed |
| `kaggle/vci_bundle.zip` (172 KB) | no (ignored) | generated by `scripts/make_kaggle_bundle.py` but it is the only bundle (the `v5` bundle is not recovered) |
| `packages/server/probe.out` | **yes (tracked)** | see 6; output of `zz-probe.test.ts` |
| `vci_brain/artifacts/` | no (ignored) | training evidence (section 4) |

## 6. Scratch and stray files inside packages

| Path | Trk | Imp/Cmd/Tst | Finding | Action |
|---|---|---|---|---|
| `packages/server/tests/head.tmp` (15,835 B) | yes | none (`git grep "head\.tmp"` empty; vitest includes `*.test.ts` only) | the beginning of an older `benchmarks.test.ts` draft (first line differs from the live file at byte 58). Replay by-product | **PROPOSE DELETE** |
| `packages/server/tests/tail.tmp` (4,647 B) | yes | none | the later part of an older draft (contains `const target: Target = { kind: "cli", agentId: "a" }`, which also exists in the live `benchmarks.test.ts`) | **PROPOSE DELETE** |
| `packages/server/tests/zz-probe.test.ts` | yes | runs inside `vitest run`; writes `probe.out` into the working directory; no `expect` | scratch probe with side effects on every run | RETAIN for now; propose delete together with `probe.out` (changes the documented server test count by 1) |
| `packages/server/tests/flow-scratch.test.ts`, `flow-dbg.test.ts` | yes | run in suite, no `expect`, never fail | scratch; they exercise `flow-kit` but assert nothing | RETAIN (their removal changes test counts documented in RECOVERY_REPORT) |
| `packages/server/tests/zz-smoke.test.ts` | yes | skips without `OUT` env | scratch inspection; RECOVERY_REPORT lists it as stale | RETAIN |
| `packages/server/tests/zz.test.ts` | **deleted in the working tree by another agent** | n/a | not touched by this audit | none (note for the coordinator: confirm the deletion was intended) |

## 7. Scripts, duplicates and competing implementations

| Item | Finding | Action |
|---|---|---|
| `scripts/audit-unused-exports.cjs` | used by the audit docs (`docs/vci-brain/*`) | RETAIN |
| `scripts/join_parts.py`, `check_kaggle_bundle.py`, `make_kaggle_*.py`, `vci-compute-estimate.py` | referenced by `docs/vci-brain/KAGGLE_ROUND_V5.md` and each other | RETAIN (Kaggle regeneration path) |
| `scripts/keep-awake-while.ps1` | no reference found in tracked files; keep-awake helper for long training runs | RETAIN (uncertain) |
| `scripts/openclaw/sync-plugin.mjs` | documented in `docs/engineering/STACK.md` | RETAIN |
| Duplicate: two failure classifiers (`harness/routing/faults.ts`, `server/router/availability.ts`), two rankers, three real-prompt proofs, four device-scan call sites | documented as duplicates D1 to D5 in `docs/vci-brain/DUPLICATE_AND_UNUSED_CODE_REPORT.md`; all are live and behaviour-bearing | RETAIN; refactor only with approval |
| Unreferenced exports `registerDesktopBridge`, `desktopBridge`, `listAcpModels`, `liveSessions`, `loadSnapshot` etc. | export-level dead code (same report); **not file deletions**. `listAcpModels` belongs to the ACP code reviewed in `ACP_REGRESSION_REPORT.md` and has no test | RETAIN (a call-graph check was not repeated in this audit) |
| Old role-based router, orchestrate modes, `calibrate.ts`, `role-router.ts` | already removed on purpose; copies are in `D:\recovery\stale` (verified absent from the tree) | n/a |
| `mock.ts.removed` vs `test-support` `MockProvider` | duplicate (3.5) | see 3.5 |
| Competing local-inference loaders | none in the repo (same report section 4) | n/a |

## 8. Pre-flight for the coordinator, per proposed deletion

1. `git grep -n <basename>` once more (untracked files from parallel agents may add references).
2. For `.tmp` files: confirm `git diff` shows `benchmarks.test.ts` was not edited to depend on them; run `npx vitest run tests/benchmarks.test.ts` in `packages/server`.
3. For `fix-test-4.mjs`: confirm `patchlib.mjs` is still absent; `node --check` is not needed because it cannot import.
4. For `mock.ts.removed`: copy to `D:\recovery\stale` (outside this audit's rights) first, then `npm run build --workspace @harness-studio/providers` only (not root build) and the providers tests.
5. For the nested `vci_brain/inference/vci_brain/`: `diff` the two `test_worker_real.py` files again, then `python -m pytest vci_brain/tests -q` (compare collected-test count).
6. Never delete anything under `D:\recovery`, `vci_brain/artifacts`, `kaggle/`, `.openclaw-harness-state/`, or any `node_modules`/`dist`.
