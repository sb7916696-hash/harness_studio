# RLVR progress tracking: what was built, evidence, what remains

Status 2026-11-23. Class label: **unit-tested only, not wired, nothing live was run.** No server, port, model, network call to an app, or
training run was used. The report CLI was run on a synthetic fixture in a scratch directory only. Concept and literature record:
`docs/engineering/RLVR_MODEL_PROGRESS.md`.

## What was built (all new files, no existing file edited)

| File | Purpose |
|---|---|
| `packages/server/src/rlvr/rewards.ts` | Pure reward functions: `outcomeReward`, `toolCallValidity`, `schemaValidity`, `routingReward`, penalties, `hackingGuard`, `protectedViolations`, `compositeReward` with documented weights |
| `packages/server/src/rlvr/trajectory.ts` | zod `TrajectorySchema`, `TrajectoryRecorder` (append-only JSONL, redaction through `globalRedactor` + `scrubString`, refuses a dir inside a git repo, prompts stored only on opt-in), `readTrajectories` |
| `packages/server/src/rlvr/progress.ts` | `buildProgressReport` (by app/model/level/intent/connection/error class, trends with Newcombe-Wilson interval, series, failure modes, fallback frequency, calibration table), read-only `loadProgressInputs`, `renderMarkdown` |
| `packages/server/src/rlvr/groups.ts` | `buildGroups` (GRPO-style groups, mean-centred or std-normalised advantages, degenerate groups dropped, held-out excluded), `buildRftSet` (verified passes only), `writeJsonl` |
| `packages/server/src/rlvr/index.ts` | barrel |
| `packages/server/tests/rlvr.test.ts` | 30 unit tests |
| `scripts/rlvr_report.ts` | read-only CLI: `npx vite-node scripts/rlvr_report.ts --data-dir DIR [--out BASE] [--min-sample N] [--windows 7,30] [--format md\|json]` |

Design points: success counts only passes with `verified === true` (unverified and legacy rows are listed as "uncredited"); trends say
"insufficient data" below the minimum sample (default 20 per window); the loaders parse files directly because `OutcomeLedger` and `TaskStore`
constructors can rewrite their files on load, which a read-only consumer must not trigger.

## Evidence

- `cd packages/server && npx vitest run tests/rlvr.test.ts`: 1 file, **30 tests passed** (rewards, guard cases, schema and recorder
  including torn lines / redaction / append-only / git-repo refusal, Wilson and trend labels on fixtures, calibration, read-only loading with
  unchanged bytes and mtime, group and RFT exports, JSONL write).
- `npx tsc -p tsconfig.json --noEmit` filtered to `rlvr`: no errors.
- CLI run on a synthetic 60-row fixture in the session scratch directory: produced `.md` and `.json`, the fixture directory contained only
  its original file afterwards, and the real `~/.harness` was never read.

Not covered: the tests dir is not part of the `tsc` include, so the test file is type-checked only by vitest's transform (no type errors
are reported there); there is no integration test against a real `OutcomeLedger` file or `TaskStore` file written by the live server
(the loader reads the documented formats from `outcomes/ledger.ts` and `session/task-state.ts` but was exercised on a hand-made fixture).

## What remains for real integration (follow-ups touching files other agents own; none were added)

The recorder needs to be called where a routed attempt's final verdict is known. Hook points, in order of value:

1. **`packages/server/src/session/verify-turn.ts`, `finishRoutedTurn`, in the `finally` block next to `settleTurnOutcomes(...)`.** Here the
   verdict, the `VerifyResult`, the changed files, the decisions (app, model, effort, level, tried/fallbacks) and the repair rounds all exist.
   Code to add (sketch, import from `../rlvr/index.js`):

   ```ts
   try {
     const last = [...d.decisions()].reverse().find((x) => x.picked !== null);
     if (last !== undefined && last.picked !== null) {
       const [app, ...rest] = last.picked.split("/");
       const changes = changedFilesSince(d.before, d.rows(), d.workspaceRoot).map((f) => ({ path: f.path, status: f.change }));
       const violations = protectedViolations(changes);
       const status = verification === null ? "unverified" : verification.status === "pass" ? "pass" : verification.status === "fail" ? "fail" : "unverified";
       const rb = compositeReward({
         verdict: status, verifierSource: "harness", verificationRan: verification !== null && !verification.aborted,
         protectedViolations: violations, verifierErrored: verification?.aborted === true,
         routing: { decidedApp: app!, decidedLevel: last.rating.level, finalApp: app!, verdict: status },
         durationMs: verification?.durationMs ?? 0, repairRounds,
         fallbackHops: last.tried.filter((t) => t.result !== "answered").length,
       });
       recorder.record({ trajectoryId: newTrajectoryId(), taskId: /* TaskRecord id */, attemptId: /* AttemptRecord id */, promptHash: hashPrompt(last.prompt),
         decision: { app: app!, model: last.model ?? (rest.join("/") || null), effort: last.effort ?? null, level: last.rating.level, via: "unknown", intent: classifyIntent(last.prompt), fallbacks: [] },
         verification: { status, source: "harness", ran: verification !== null && !verification.aborted, command: verification?.command ?? null, testsModified: violations.length > 0, protectedViolations: violations, errored: verification?.aborted === true },
         reward: { components: rb.components, total: rb.total, unguardedTotal: rb.unguardedTotal, guard: rb.guard },
         usage: { durationMs: verification?.durationMs ?? 0, repairRounds },
         startedAt: /* turn start */, endedAt: Date.now() });
     }
   } catch { /* recording never breaks the turn */ }
   ```

   `RoutedTurnFinish` needs a new optional `rlvr?: TrajectoryRecorder` and the caller in `session/manager.ts` (~line 690) passes
   `new TrajectoryRecorder(dataDir)` (one per data dir). `fileChanges` on the `TaskRecord` can replace `changedFilesSince` if a task id is in hand.
   Caveat: `finishRoutedTurn` does not know the task or attempt id of the `TaskStore`; pass them in or use the decision timestamp as `attemptId`.

2. **`packages/server/src/session/task-state.ts` `TaskStore.verify()`** (final verification) and **`recordFallback()`**: emit nothing there; the
   report reads `finalVerification` and `fallbacks` from `task-state.json` already, so no change is needed unless a per-attempt trajectory is wanted.

3. **`packages/server/src/outcomes/index.ts`, `attachOutcomeLedger` / `router.setOutcomeSink`**: the router's per-attempt rows (quota, busy,
   timeout failures that never reach verification) can be recorded here as trajectories with `verification.status: "not-applicable"` so the
   failure taxonomy includes infrastructure failures. They get reward 0 by the guard, which is correct, and are excluded from groups.

4. **`packages/server/src/openclaw/brain.ts` (decision result)**: capture the brain's `confidence` into `decision.brain.confidence` so the
   calibration table has data. The `Facts` type in `openclaw/policy.ts` has to expose a confidence first (check what the decision tool
   returns; today the report's calibration table is empty).

5. **Router exploration logging** (for offline bandit evaluation): record the probability of each pick in `decision.brain.signal` or a new
   schema field before any exploration is enabled.

6. **`packages/server/src/benchmarks/internal.ts` run loop**: record each internal-benchmark run as a trajectory with `split: "heldout"`
   for the held-out tasks and `train` otherwise, using `Grade` (`testsOk`, `protectedOk`) as the harness verdict.

7. **Route/CLI exposure (optional):** a read-only `GET /api/rlvr/progress` calling `buildProgressReport(loadProgressInputs(dataDir))`, and an
   `npm run rlvr:report` script entry. Both touch files others own; the CLI already works standalone.

Other open items: unify the 3-level ledger scale and 5-level router scale; decide the held-out task list; add a periodic hand audit of verified
passes; tune reward weights with data; choose where `promptText` is stored if training needs it (default is hash only).

## Update 2026-11-25: wired (class: mock, stand-in agents)
Hook point 1 is implemented: `session/rlvr-hook.ts` is called from `finishRoutedTurn` (both exits) with task and attempt ids from `LiveTask.ids()`; files go to `<dataDir>/rlvr/trajectories.jsonl`; read-only `GET /api/rlvr/progress` (routes/rlvr.ts). Brain confidence is recorded as null (`advise` returns a constant 0.8, not a stated confidence). Report script: `npx vite-node scripts/rlvr_report.ts --data-dir <dataDir>` from the repo root. Hook points 2-7 are still open; details: `product-gaps.md` section 5.
