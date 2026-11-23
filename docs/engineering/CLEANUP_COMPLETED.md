# Cleanup completed

Policy followed (see `CLEANUP_AUDIT.md`): delete only what is proven unnecessary; retain when uncertain; one exact path at a time; copy kept outside the repo first; related tests run after. Everything removed from the repo is also in git history (baseline `f6ed2a2` / `5896447`) and in the copies listed below.

## Removed from the repository (exact paths)

| Path | Why unnecessary (checked) | Copy kept at | Tests run after |
|---|---|---|---|
| `fix-test-4.mjs` | imported `./patchlib.mjs`, which does not exist, so it cannot run; its patch is already applied in `packages/harness/tests/real-world-regressions.test.ts`; no references in code, scripts, package.json, docs or tests | `D:\recovery\stale\root-scratch\` | harness `real-world-regressions` (24 pass) |
| `packages/server/tests/head.tmp` | draft fragment of `benchmarks.test.ts`; not a `*.test.ts`, not referenced | `D:\recovery\stale\root-scratch\` | server `benchmarks` (16 pass) |
| `packages/server/tests/tail.tmp` | same kind of draft fragment | `D:\recovery\stale\root-scratch\` | same |
| `b1.py`, `b2.py` | CPU benchmark scratch scripts of the retired custom Transformer; unreferenced. (Audit proposed *move*; moved out of the repo, kept as evidence.) | `D:\recovery\stale\root-scratch\` | none needed (unreferenced) |
| `vci_brain/inference/vci_brain/tests/unit/test_worker_real.py` (+ its three empty parent dirs `vci_brain/inference/vci_brain/{tests/unit,tests,}`) | byte-identical (`cmp`) to `vci_brain/tests/unit/test_worker_real.py`; nothing imports the path; its presence made `pytest vci_brain` abort at collection with a duplicate-module error | `D:\recovery\stale\dup-tests\` | full `pytest vci_brain`: 185 passed, 40 skipped, 1 failed (pre-existing, see FINAL_ACCEPTANCE_REPORT) |

Also deleted outside the repo, on the user's explicit instruction: the four raw `winfr` output folders `D:\Recovery_20261121_112656`, `_114458`, `_120244`, `_133225` (~49 GB). `D:\recovery`, `D:\GAMES`, `D:\PERSONAL` were not touched.

## Deliberately retained (audit said retain / not yet provable)

`SETUP-COPY.md`, `report.md`, `start-thevel.vbs`, all of `vci_brain/` (custom-model `model/`, `tokenizer/`, `training/`, `vci.py` backend and the run B/C artifacts stay until BotPsy acceptance is complete), `kaggle/`, `.openclaw-harness-state/`, `node_modules/`, `dist/`, the scratch tests `flow-dbg`, `flow-scratch`, `zz-smoke` (removal would change documented test counts), `packages/server/probe.out` + `zz-probe.test.ts`, `packages/providers/src/adapters/mock.ts.removed` (only parked copy of the old mock; save a copy outside the repo before ever deleting it). Nothing in `D:\recovery`, nor the OpenClaw checkout, was modified.
