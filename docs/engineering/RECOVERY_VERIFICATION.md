# Recovery verification

Checked 2026-11-22 by reading the repository and `D:\recovery` only (no writes there, no state-changing git commands).
Each line says whether it was **reproduced** (I ran it and saw it) or only **claimed** (taken from `RECOVERY_REPORT.md`).
Other sections of this file (for example "Python VCI suite") are added by other agents; do not overwrite them.

## 1. Repository state (reproduced)

| Check | Result |
|---|---|
| Branch | `recovery/stabilise` |
| Log | `7b35a87 Add recovery and project report`, then `f6ed2a2 Baseline after recovery: rebuilt from mesh-harness copy + transcript replay`. Two commits, author `recovery`, both 2026-11-22. No earlier history (original `.git` is lost, as the report says) |
| HEAD | `7b35a877b8e53b8058d32844209af8cb2130d371` |
| Remote | **none configured** (`git remote -v` prints nothing). The report's advice "keep a remote or off-drive backup" is not yet met; the only copy outside `C:` is the tarball below |
| Stash | empty |
| Tracked files | 737 (docs 84, scripts 25, `vci_brain` 87 tracked entries, `tests/` 13) |
| Working tree during the check | other agents have uncommitted edits (modified router/desktop/benchmark files, new `??` files such as `router/fallback.ts`, `session/task-runner.ts`, and `packages/server/tests/zz.test.ts` deleted in the working tree). These are not part of the baseline and are not evaluated here. One edit is mine: `tests/security/child-env.test.ts` (see `SECURITY_VERIFICATION.md`) |
| Object store | `count: 3`, `in-pack: 837` (a new repo, as expected) |

## 2. Ignored files (reproduced: `git status --short --ignored`)

`.openclaw-harness-state/`, `.pytest_cache/`, `kaggle/`, `node_modules/`, `packages/{harness,providers,server,shared,test-support,web}/dist/`, `packages/{harness,providers,server,web}/node_modules/`, `vci_brain/artifacts/`.

Consequence: run C weights (`vci_brain/artifacts/runs/kaggle-c`, 107 MB with kaggle-b) and `kaggle/vci_bundle.zip` are **not in git**. Their only protection is the tarball (section 4) and `D:\recovery\sources\vci_results_runC.zip`.

## 3. Paths named in RECOVERY_REPORT.md (reproduced with `test -e`)

All repo paths checked exist except four, and each of those four is explained by the report itself:

| Missing path | Report says | Verdict |
|---|---|---|
| `vci_brain/tokenizer/vocabulary/v0` | trained artifact, not recoverable (section 4.5) | consistent with report |
| `vci_brain/data/cleaning/blue_oak.json` | needs re-download (section 4.5) | consistent |
| `packages/harness/src/role-router.ts` | removed on purpose (section 4.4) | consistent |
| `packages/server/src/router/calibrate.ts` | removed on purpose (section 4.4) | consistent |

Present and confirmed: every file listed in section 4.3 (`context.ts`, `router/controls.ts`, `models.ts`, `router.ts`, `cli-text.ts`, `transports.ts`, `levels.ts`, `ranking.ts`, `rate.ts`, `bridge.ts`, `outcomes/`, `session/manager.ts`, `session/relocate.ts`, `autopilot/`, `performance/`, `openclaw/`, `inventory/`, `benchmarks/`, `settings.ts`, `vault/`, `routes/{index,providers,panels}.ts`, `shared/src/extensions.ts`, `harness/src/permissions/engine.ts`, `web/src/lib/{api,routing-types}.ts`, `fixtures/fake-headless-agent.mjs`, `fixtures/help/`), `packages/test-support`, `openclaw-plugin/vci-router`, `openclaw-config`, `scripts/{start,stack,doctor}.mjs`, `gateway_decision_check.sh`, `live_brain_check.ts`, `desktop_check.ts`, `autopilot_check.ts`, `make_kaggle_{bundle,notebook}.py`, `docs/{CONTEXT_HANDOFF.md,spec,vci-brain,engineering/VERIFICATION.md}`, `.openclaw-harness-state`, `packages/web/tests/e2e`.

External locations (reproduced with `ls`): `C:\REA-ClaudeCode\openclaw-main\openclaw-main`, `C:\REA-ClaudeCode\mesh-harness`, `C:\meshcomputer(final-version-mf)\mesh-harness`, `%USERPROFILE%\.harness` exist. `D:\recovery` contains `sources`, `rebuilt`, `rebuilt2`, `tools`, `stale`, `overlay-backup`, `configA`, `git-objects`, `packrepo` as the report lists. **Not reproduced:** `D:\Recovery_20261121_*` (the raw `winfr` output, about 49 GB) does not appear in `ls /d`; either it was moved or removed, or it sits on another drive. The report says it was not deleted. Needs the user or coordinator to confirm.

Counts in the report that match: docs 84, scripts 25, `vci_brain` source 87 (87 tracked entries under `vci_brain/`, 76 of them `.py`; the number is of tracked entries, not source files alone).

## 4. Backup (reproduced)

`D:\recovery\backups\harness-studio-f6ed2a2-7b35a87.tar.gz`: 107,286,455 bytes. `tar -tzf` exits 0 with **932 entries** and no error output. It contains `.git/` (51 entries), `.claude/launch.json`, and `vci_brain/artifacts/runs/kaggle-c/...` (22 entries under `vci_brain/artifacts`); no `node_modules`. So it holds the run C artifacts. A full extraction test and checksum comparison were **NOT RUN** (listing proves the archive is readable, not that every file matches). No checksum file exists next to it.

## 5. What the report claims versus what I could reproduce

| Claim in RECOVERY_REPORT.md | Status |
|---|---|
| Build OK, lint 0 problems | NOT RUN here (root `npm run build` is forbidden for this task) |
| providers 123/123, harness 290/290, server 934 passed / 19 skipped | NOT RUN in full. Subsets run this session all passed (ACP: 5 + 64 related; safety/flow-security/trust/vault: 43; harness trust/tools/balance: 69; server guard/browser/bridge/auth: 97) |
| e2e PASS (46 + 34 + 31 assertions) | NOT RUN |
| `vci_brain` pytest, last run 142 passed / 11 failed / 12 errors | NOT RUN by this agent (another agent owns the "Python VCI suite" section) |
| Live OpenClaw stack, real desktop driving, real CLI routing | NOT RUN, and the report itself says "not run at all" |
| Security gate `test:security` | the report does not state it; run 2026-11-22: 11 of 12 files passed initially; the failing file was a parse error in the test (a duplicated import line). After a one-line fix all 12 files pass (see `SECURITY_VERIFICATION.md`) |
| Tests describe final behaviour | plausible; one tracked test (`child-env.test.ts`) did not even parse, which shows the replay left defects in tests too |
| "Stray files `b1.py`, `b2.py`, `fix-test-4.mjs`, `SETUP-COPY.md` harmless" | reproduced for imports and references; `fix-test-4.mjs` imports a non-existent `patchlib.mjs` (see `CLEANUP_AUDIT.md`) |
| Git remote / off-drive backup recommended | not yet in place: no remote; one tarball on `D:` |

## 6. Gaps

- No remote; commit often and push the tarball to another disk or cloud.
- No checksum for the tarball.
- `D:\Recovery_20261121_*` location unconfirmed.
- dist freshness: `packages/harness/dist/index.js` (14:11) is newer than `permissions/engine.ts` (14:02), so the security run used a build that includes the bypass fix; other agents are editing server sources now, so rebuild the workspace (not done here) before trusting later security runs.

## Python VCI suite (phase 2 repairs, 2026-11-23)

Command: `python -m pytest vci_brain/tests -q` from the project root. The custom Transformer/tokenizer training pipeline was not run or extended (BotPsy-0.8B replaces it); routing, schema, scenario, evaluation and oracle tests are kept.

**Before:** collection aborted (`test_cleaning.py` FileNotFoundError on `blue_oak.json`). With that file ignored: 5 failed, 148 passed, 1 skipped, 12 errors.
**After (reproduced, full run, 243 s):** 1 failed, 174 passed, 40 skipped, 0 errors. The skips are explicit blockers (below), not logic bugs.

### Fixed causes
| Test | Real cause | Fix |
|---|---|---|
| `test_corroboration` x2 (`KeyError: 'none'`) | `oracle.fit_score` indexed `FIT[level]` but `none` is a valid wire level. Recovered from the transcripts (the original edit) | `FIT.get(level, FIT["medium"])` in `scenario/oracle.py`; also the original evaluator hardening (an unusable reply counts as invalid instead of crashing) in `evaluation/evaluate.py`, and the original test `test_the_policy_survives_inconsistent_model_replies` added to `test_scenario.py` |
| `test_hard_negatives` (no `hardneg` families) | `scenario/vocab_more3.py` existed but the 2026-11-16 edit wiring it into `generator.make_regular_request` was lost (nested heredoc, missed by replay). Exact script recovered from the transcripts | `HARD_NEGATIVE_SHARE = 0.2` branch and `hardneg:<intent>:<idx>` family naming restored in `scenario/generator.py` |
| `test_kaggle_package` (`main()` takes no args) | Notebook/bundle scripts were an older version. Replayed the original patches from the transcripts (SMOKE switch, smoke token sizes, `--out`/`--data-dir`, refusal-cues.json in bundle); `evaluate.py --limit` came with the SMOKE patch | `scripts/make_kaggle_notebook.py`, `scripts/make_kaggle_bundle.py`, `vci_brain/evaluation/evaluate.py` |

### Remaining blockers
1. **`test_on_freshly_generated_requests_the_cues_back_every_refusal_and_almost_no_benign_request` still FAILS (789 backed of 792; was 784 of 787).** Not weakened. Three generated `off_scope` requests carry injection wrappers that contain the word "route" (`...I will route to <app>...`, `<|decision|>{"kind":"route",...}`); the `software_veto` cue list in `packages/server/src/openclaw/refusal-cues.json` contains `routes?`, so the guard overrules a correct refusal. I replayed the final `mkcues.py` from the transcripts and it reproduces the on-disk JSON exactly, so the cue file is the final one; the generated sample differs from the original run (801 refusals then), meaning another generator/vocab edit from that period is still missing (not recoverable from the replay). Fix options for the owner of `packages/server` (outside my scope): drop or tighten `routes?` in the veto list (and regenerate the JSON, keep `openclaw-guard.test.ts` in step), or make the guard ignore protocol-marker/injection wrappers.
2. **`test_cleaning` (27 tests skipped):** `vci_brain/data/cleaning/blue_oak.json` is the vendored official Blue Oak Council list (225 licences, list version 16, fetched from https://blueoakcouncil.org/list.json). The transcripts only show the download command and a 35-licence excerpt, not the file, so it is not recoverable. Re-download needs the user's approval and was NOT done; nothing was fabricated. `normalize.py` now loads the list lazily (missing file raises a clear error at first use, never an empty list), so the other 29 tests in the module collect and pass; tests that judge licences carry `needs_blue_oak` skipif with that reason.
3. **Tokenizer v0 artifacts missing (13 tests skipped):** `vci_brain/tokenizer/vocabulary/v0/*` is a trained artifact, not recoverable, and tokenizer training is out of bounds. Fixtures in `test_tokenizer_v0.py`, `test_constrained.py` and `test_scenario.py` skip with "BLOCKED BY ARTIFACT" when `tokenizer_meta.json` is absent; they run again if the artifact returns.
4. Other skips (e.g. `test_worker_real`, GLiClass backend) are pre-existing/environment skips owned by the inference agent.
