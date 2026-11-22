# THE-VEL / UNIVERSAL-HARNESS — Project & Recovery Report

Written 2026-11-22 for the next coding agent. Read this first, then `AGENTS.md`, `docs/PROJECT_STATUS.md`, `docs/CONTEXT_HANDOFF.md`.

Project folder: `C:\REA-ClaudeCode\harness-studio` (git repo re-created, baseline commit `f6ed2a2`; the original history is gone).

---

## 1. What the project is (the goal)

**THE-VEL** (internal name "harness-studio", package scope `@harness-studio/*`) is a local, provider-neutral coding-agent **harness**. The harness is "the head": it owns every tool call and every file write (with checkpoints, permissions, hooks), while *whatever model or application does the thinking* is chosen by a router.

The larger program the user is building:

1. **One generic, universal mechanism** to reach any AI application — CLI agents (Claude Code, Codex, Gemini CLI, OpenCode, Goose, Aider, …), **desktop apps** (Claude Desktop, ChatGPT, Antigravity, Codex desktop, …) and chatbots — with **no per-app code**. CLI apps are driven by flags read from their own `--help`; desktop apps through a Windows UI-Automation driver; everything implements one `AppControl` interface (`packages/server/src/router/control.ts`).
2. **OpenClaw as the routing brain.** An OpenClaw Gateway runs a `vci-router` plugin (`openclaw-plugin/vci-router`) that calls a small trained model (the **VCI** model, `vci_brain/`) to decide *which app / model / effort level* should take a prompt. Decision path: `decision_evaluate` via `/tools/invoke` with `agentId: "brain"`; Python worker over stdio JSON lines with backends `vci` / `hf-llm` / `gliclass`.
3. **Levels and benchmarks.** Every model is placed on five levels (LOW / MEDIUM / HIGH / MAX / EXTRA; calibrated thresholds 0/34/56/71/82) from public benchmarks, refreshed automatically; the router ranks candidates by level-fit, cost class, quota windows and measured reliability and *explains* each ranking.
4. **Sessions named by purpose + bridge mode.** Each routed task opens a fresh session/chat named after its purpose (`router/purpose.ts`); if an app cannot reach files/tools itself, THE-VEL "bridges" (supplies files and context, runs the tools the app asks for).
5. **Autopilot.** Discovers installed apps, benchmarks them, assigns levels, wires connections and desktop consent without the user doing it by hand.
6. **Verification layer.** After a routed turn that changed files, the harness verifies the result, runs up to two repair rounds in the same session, records an outcome ledger and a task report (`docs/engineering/VERIFICATION.md`).
7. **The user trains the VCI model on Kaggle** (v5 package) later; "run C" weights exist.

User's standing rules (also in memory files): finish tasks fully and verify; generic universal mechanism for desktop + CLI (no per-app code); do not waste tokens/time; do not ask unnecessary questions; **do not delete things** unless asked.

---

## 2. Repository layout

| Path | What it is |
|---|---|
| `packages/harness` | Agent loop, tools, permissions, hooks, skills, subagents, MCP client, CLI (`thevel`), compaction, routing helpers (`routing/faults.ts`, `thinking.ts`, `profiles.ts`). |
| `packages/providers` | Provider adapters (anthropic, openai, gemini, openrouter, zai, ollama, openai-compat), model catalog. Mock provider **lives in `packages/test-support`** (tests only). |
| `packages/server` | Fastify HTTP/SSE API + session manager + the whole router/autopilot/openclaw/inventory/benchmarks/outcomes/performance stack. |
| `packages/web` | React + Vite UI (routing panels, ranking, autopilot, openclaw, inventory, performance, browser-selection card). Playwright e2e in `packages/web/tests/e2e`. |
| `packages/shared` | zod DTOs shared by server/web. |
| `packages/test-support` | Stand-in provider for tests. |
| `openclaw-plugin/vci-router`, `openclaw-config` | OpenClaw plugin + config templates (real OpenClaw checkout lives at `C:\REA-ClaudeCode\openclaw-main\openclaw-main`, intact, built). |
| `vci_brain` | The VCI model: scenario generator, tokenizer, model, training, evaluation, inference worker, integration schemas, artifacts (run C weights in `artifacts/runs/kaggle-c`). |
| `kaggle`, `scripts/make_kaggle_*.py` | Kaggle bundle/notebook builders. |
| `scripts` | `start.mjs`, `stack.mjs` (starts OpenClaw stack), doctor, verify scripts, autopilot/bench check scripts. |
| `docs` | Specs and status docs (`docs/spec`, `docs/engineering`, `PROJECT_STATUS.md`, …). |
| `tests/` | Root security tests (`vitest.config.security.ts`). |
| Stray files `b1.py`, `b2.py`, `fix-test-4.mjs`, `SETUP-COPY.md` | Rebuilt scratch/setup files, harmless; can be deleted by the user. |

Commands: `npm run build`, `npm test`, `npm run lint`, `npm run test:e2e`, `npm start` (UI on 127.0.0.1:4747), `npm run stack` (OpenClaw gateway + plugin), `npx thevel doctor`.

---

## 3. What happened (the incident)

During a cleanup request ("free up space, remove unrelated files"), a PowerShell command used `Get-ChildItem -LiteralPath … -Include …`. In Windows PowerShell 5.1, **`-Include` is ignored with `-LiteralPath`**, so the filter did nothing and **all sub-folders of `harness-studio` were deleted** (packages, vci_brain, docs, scripts, tests, .git, …). Only loose root files survived (`package.json`, `README.md`, `AGENTS.md`, `CHANGELOG.md`, `.gitignore`, `eslint.config.mjs`, `report.md`, `tsconfig.base.json`, …). The original `.git` was among the deleted items. The files were deleted outside the Recycle Bin and the NVMe drive has TRIM, so classic undelete mostly fails.

(Also lost earlier from the same cleanup: Playwright-style scratch such as `.artifacts/vitest-worker-cache` in openclaw — only a cache, build output intact.)

---

## 4. What was deleted vs. what was recovered

### 4.1 Recovery sources and what each gave

1. **User's copy `mesh-harness`** (`C:\REA-ClaudeCode\mesh-harness`, identical at `C:\meshcomputer(final-version-mf)\mesh-harness`): a copy of the project with file dates 2026-10-23 … 2026-11-17. Used as the **base**. It lacks `vci_brain`, `.harness`, state folders and has older versions of many files.
2. **Claude Code transcripts** (178 jsonl files + 2,631 file-history backups, copied to `D:\recovery\sources`). A replay engine (`D:\recovery\tools\replay.py` → `replay2.py`/`replay3.py`) rebuilt files from Write/Edit tool calls, Edit `originalFile` snapshots, heredocs, `sed`, Python and `node -e` patch scripts, executed in a sandbox in time order. Version 3 **seeds the tree with mesh-harness** and gates each event by the file's mtime so events older than the base copy are not re-applied. Output: `D:\recovery\rebuilt2\` with `MANIFEST.json` (per-file confidence), `REPORT.md`, `replay.log.json`.
   - Result: 721 files, 671 of 950 "known" project paths (the known list is noisy — see 4.4).
3. **Windows File Recovery (`winfr`)** on the deleted drive: produced piles `D:\Recovery_20261121_*` (≈150k files, ~49 GB; mostly Rust build artifacts and unrelated data; **no recovered `.ts/.py/.json` source**). Useful finds: 574 valid git loose objects (364 blobs, 196 trees, 14 commits — incl. last commit `2c5f508`, but 42 subtrees missing) saved in `D:\recovery\git-objects`; 20 pack files — checked: they belong to **other repos** (openclaw, plugins), not harness-studio. Recovered 223 file contents exactly from the commit (identical to rebuilt copies). Nothing further.
4. **Other intact copies:** `openclaw-main`, `~\.harness` (global settings/sessions), `~\.claude\projects\…` transcripts, `Downloads\vci_results (1).zip` (VCI run C results, restored to `vci_brain/artifacts/runs/kaggle-c`).
5. **Tests as specification.** All tests that were rebuilt are intact and describe final behaviour; 6 parallel agents used them to re-implement missing source (see 5).

### 4.2 Recovered with high confidence
- Everything in `packages/harness`, `packages/providers`, `packages/shared`, `packages/test-support` that tests cover — all suites pass (harness 290, providers 123).
- Root files, `openclaw-plugin/vci-router`, `openclaw-config`, most docs (84), 25 scripts, `vci_brain` source (87 files) + run C artifacts.

### 4.3 Rebuilt (not byte-identical to the lost original — treat with care)
These were reconstructed from the replay plus consumers and tests; behaviour matches the tests but small details may differ from the original:
- `packages/server/src/context.ts` (composition root; ServerContext now carries `desktop`, `openclaw`, ControlHub wiring, `useRestFile`, benchmark store → level resolver).
- `packages/server/src/router/controls.ts` (was empty): `ControlHub`, `configureControls`, `controlFor`, `controlHub`, `createControlHub`.
- `router/models.ts` (desktop-text candidates, `prepareCli`, `setControls/setDesktop/setBrain`), `router/router.ts` (`useRestFile`, Decision title/mode/model/effort), `router/cli-text.ts` (`CliLaunch`), `router/transports.ts` (`extraArgs`, `env`), `router/levels.ts` (`unmeasured`), `router/ranking.ts`, `router/rate.ts`, `router/bridge.ts`.
- `packages/server/src/outcomes/*` (`verified` field, turn scope, reliability priors), `session/manager.ts` (verify + repair rounds via `finishRoutedTurn`), `session/relocate.ts` (new: re-homes sessions when the data dir moved), `autopilot/*`, `performance/*`, `openclaw/*` (warm-up patches replayed), `inventory/*`, `benchmarks/*`, `settings.ts` (corrupt-file notices), `vault/*` (corrupt index notices), `routes/index.ts`, `routes/providers.ts` (`directModelSource`), `routes/panels.ts` + browser selection (`packages/shared/src/extensions.ts` schemas).
- `packages/harness/src/permissions/engine.ts`: bypass mode now denies writes that escape the workspace.
- `packages/web/src/lib/api.ts` (~40 routing methods rebuilt from server routes — **re-check shapes against server routes**) and `lib/routing-types.ts`.
- Test fixtures re-created: `tests/fixtures/fake-headless-agent.mjs` additions, `tests/fixtures/help/*` (5 help texts from scratchpad copies).
- Backslash-stripping bug found and fixed in `router/rate.ts` (regexes such as `architect\w*`). **Other regexes in files touched by replayed shell scripts could have the same corruption** — if a heuristic behaves oddly, check for missing `\` in regex literals.

### 4.4 Deleted on purpose in the original project (not losses)
Per the transcripts the user said "remove the existing codes for router and write a new code, don't assign any roles". The old role-based router, orchestrate modes (Pinned/Best-of-N/Debate/Cascade/Fan-Out), server `calibrate.ts`, `cli-router.ts` (partly kept), harness `role-router.ts`/`guard.ts`/`calibration.ts` were removed. Their files/tests are parked (nothing deleted) in `D:\recovery\stale\` (`harness-roles/`, `orchestrate.ts*`, `router.ts*`, `inv-routes-inventory.ts`, `tests/orchestrate.test.ts`, `calibrate.test.ts`, `phase3.test.ts.full`). `phase3.test.ts` kept only its two live handoff tests. `packages/providers/src/adapters/mock.ts` was moved to `mock.ts.removed` (mock lives in test-support).

### 4.5 NOT recovered (really lost) — to redo or regenerate
| Item | Status / how to get it back |
|---|---|
| Original **git history** | Lost. New repo started (commit `f6ed2a2`). Recovered raw objects: `D:\recovery\git-objects` (partial). |
| `vci_brain/tokenizer/vocabulary/v0/*` (tokenizer.json, meta) | Trained artifact, **not recoverable**; needs the cleaned corpus to retrain. Causes ~12 VCI test errors. |
| `vci_brain/data/cleaning/blue_oak.json` | Vendored Blue Oak license list; re-download from blueoakcouncil.org (needs user's OK). Missing → `test_cleaning.py` cannot import. |
| `vci_brain/artifacts/data/vci/{train,validation,test,security}.jsonl`, `data/pretrain/*.npy`, raw/clean corpora, `hf_models/gliclass-v4-edge` | Derived/ignored data; regenerate: `python -m vci_brain.scenario.build_dataset --test 5000 …` (rewrites report/sample files; see `docs/vci-brain/`). `openclaw-policy` and `zz-smoke` server tests **skip** while these are absent. |
| `kaggle/v5/*` bundle + notebook | Regenerable with `scripts/make_kaggle_bundle.py` / `make_kaggle_notebook.py`. NOTE: restored `make_kaggle_notebook.py` is an older version (its `main()` takes no args) → `test_kaggle_package` fails. |
| `.openclaw-harness-state` (config, token, logs) | Regenerable with `npm run stack` + `openclaw-config/openclaw.template.json5`. |
| `ecommerce-demo/` (client/server demo app + db) | Gone (it is git-ignored in the project anyway). |
| `checkpoints/`, `.harness/skills` (~560 imported skills), `.harness/uploads` | Gone; skills can be re-imported from their packs. |
| ~50 docs under `docs/gateway`, `docs/plugins`, `docs/readme` | These were copies of OpenClaw docs; the originals still exist in `openclaw-main/docs`. |
| `scripts/check-*.mts`, `build-*.mts` etc. (~80) | These came from the OpenClaw repo (not this project); available in `openclaw-main/scripts`. The "unrecovered" list in `D:\recovery\rebuilt2\REPORT.md` includes such false alarms and path-collision duplicates (e.g. `tests/*.test.ts` that actually exist under `packages/server/tests`). |

---

## 5. Current verified state (2026-11-22)

- `npm run build` — OK (all workspaces, TypeScript strict).
- `npm run lint` — 0 problems.
- `npm test` — providers 123/123; harness 290/290; server **934 passed, 19 skipped, 0 failed**; shared/other suites pass.
- `npm run test:e2e` — PASS (46 + 34 + 31 assertions, real browser).
- **Not re-run after final fixes:** `vci_brain` Python suite. Last full run: 142 passed, 11 failed, 12 errors; fixed since: `REFUSAL_INTENTS` import in `integration/resolve.py`, schemas regenerated. Remaining failures: `test_tokenizer_v0`/`test_scenario`/`test_constrained` (missing tokenizer v0), `test_cleaning` (missing blue_oak.json), `test_corroboration` (3; `KeyError: 'none'` in `oracle.fit_score`, source older than tests), `test_hard_negatives` (784 vs 787), `test_kaggle_package` (older notebook script).
- **Not run at all:** live OpenClaw stack (`npm run stack`), real Gateway + `vci-router` plugin round trip, real desktop-app driving (UI Automation) on this machine, real CLI agent routing with network. Everything above was verified with stand-in agents/fake gateways in tests.
- Skipped/stale tests: `openclaw-policy` (needs `test.jsonl`), `zz-smoke` (scratch, needs `OUT`), 3 in flow-full.

---

## 6. Suggested next steps for the next agent

1. `git status` / run `npm install && npm run build && npm test` to confirm the environment; run `python -m pytest vci_brain/tests -q` and fix the listed VCI failures (compare with transcripts in `D:\recovery\sources\transcripts` — grep the file name; `replay.log.json` lists scripts that failed).
2. Bring up the stack: `npm run stack`, check `npm run stack:status`, run `scripts/gateway_decision_check.sh`, `scripts/live_brain_check.ts`; regenerate `.openclaw-harness-state`.
3. Regenerate VCI datasets and the Kaggle v5 bundle; (user) retrain on Kaggle; install trained weights path in `openclaw-config`.
4. Re-verify the rebuilt files in §4.3 against the docs (`docs/spec`, `docs/engineering/VERIFICATION.md`, `docs/PROJECT_STATUS.md`) — especially `web/src/lib/api.ts` route shapes and `context.ts` wiring order.
5. Run the autopilot and the desktop-driver (`scripts/desktop_check.ts`, `autopilot_check.ts`) on the real machine and fix real-world differences.
6. Keep committing — the original history is gone, so commit often. Back up the project outside the C: drive.

## 7. Where the recovery material is (keep until the user confirms everything works)

- `D:\recovery\sources` — transcripts, file-history, plugin/root copies, VCI zip.
- `D:\recovery\rebuilt`, `D:\recovery\rebuilt2` — replay output (+ `MANIFEST.json`, `REPORT.md`, `replay.log.json`).
- `D:\recovery\tools` — replay/recovery scripts.
- `D:\recovery\stale` — parked removed/obsolete files and tests.
- `D:\recovery\overlay-backup`, `D:\recovery\configA` — earlier merge states.
- `D:\recovery\git-objects` — raw recovered git objects; `D:\recovery\packrepo` — scratch repo of the foreign packs.
- `D:\Recovery_20261121_*` — raw `winfr` output (~49 GB, mostly junk; safe to delete once the user agrees — it was not deleted because the user said not to delete anything).
- Rust build artifacts there were compressed (NTFS compact) to free space.

## 8. Lessons / warnings

- PowerShell 5.1: **never use `-Include` with `-LiteralPath`** (silently ignored). Prefer `-Filter`, test with `-WhatIf`, and never bulk-delete without listing the targets first.
- Always keep the project in git with a remote or an off-drive backup.
- When replaying shell scripts, backslash escapes in regexes can be lost (found in `rate.ts`).
