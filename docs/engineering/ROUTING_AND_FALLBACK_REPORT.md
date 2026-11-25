# Routing, task analysis, prompt generation and fallback (Phases 8 + 9, spec 13-16, 21)

Scope: extension of the existing router. Nothing was rebuilt; `Router`, `ModelRouter`, the model pool, the window scheduler,
checkpoints/handoff, verification with two repair rounds and the outcome ledger are unchanged in role.

## 1. What was added

| File | Role |
|---|---|
| `router/task-analysis.ts` (new) | `analyzeTask`: objective, category, domains, five-level class (LOW..EXTRA) from six factors (files, dependencies, reasoning, testing, context, failure impact), required capabilities, project context, deliverables, constraints, verification requirements, minimum level, critical flag, time constraint, confidence. `reconcileBrain` / `boundBrainRating`: the brain advises inside fixed bounds. |
| `router/prompt-builder.ts` (new) | Template prompt (`task-prompt/1`) with sha256 hash; the user request is kept verbatim in its own section. |
| `router/ranking.ts` (extended) | `selectForTask`: ranked list judged against the analysis (minimum level, overkill, resting, windows, estimate-only levels). |
| `router/fallback.ts` (new) | `planFallback` (3 tiers + downgrade policy) and the continuity payload (`buildContinuity`, `renderContinuity`). |
| `session/task-runner.ts` (new) | Orchestration with injected effects: analyse, pick, prompt, lease, run, checkpoint, fallback, verify. |
| `router/models.ts` (edited) | Live path: stores `state.analysis`; the brain's level is accepted only through `boundBrainRating`; says so honestly when no queued model reaches the minimum level. |
| `routes/router.ts` (edited) | `POST /api/router/analyze` (analysis, prompt version/hash, estimate, selection with reasons; runs nothing). |

## 2. Task analysis

Class from a weighted score (files 1.2, dependencies 1.2, reasoning 1.8, testing 0.8, context 1.0, failure impact 1.6 per point 0..3):
<3 LOW, <6 MEDIUM, <10 HIGH, <14 MAX, else EXTRA. Prompt length alone never decides: length adds at most one context point and only
next to another factor (tested with an 80x repeated filler prompt). A critical task (failure impact >= 2: production, payments, security,
migrations, data loss, named critical paths) is never LOW. Minimum level = the class, one under it for MAX/EXTRA, and the class itself
for critical tasks.

Brain (`setBrain` hook, OpenClaw VCI/BotPsy): rules authoritative. Rejected: unknown level, missing/out-of-range/low confidence (<0.6),
more than one level away, any lowering of a critical task, lowering with confidence <0.75, anything below the floor set by failure
impact. Every rejection is logged in `analysis.brain.note` and the rule-based class is used. Live path: `boundBrainRating` applies the
same bounds to the easy/medium/hard rating.

Behaviour change (one existing test updated, see section 7): previously a brain "easy" replaced a rule-based "hard"; now it is not followed.

## 3. Ranking

`selectForTask` order: adequate candidates (level >= minimum, not resting, window not used up) by closeness to the task class (a level
above costs more than needed), then policy rank. Hard work is never sent to a candidate below the minimum: `needsApproval` with
`bestBelowMinimum` and the message "No available candidate meets the minimum level ...". Trivial work picks the smallest adequate level;
a MAX model is used on a typo only if nothing closer exists, and the message says so. Estimate-only levels (no benchmark) on hard work
and windows shorter than the estimate are flagged. Level sources come from `levels.ts` (read-only); capability match, availability,
benchmarks, reliability, provider status, quota, cost and app stability still enter through the existing `ModelRouter.rank` score; this
layer adds the minimum-quality judgement on top.

## 4. Prompt

Sections: Objective, User request (verbatim), User requirements (only list items the user wrote), Project context (only what was supplied),
Relevant files, Required implementation, Constraints (only from the request), Expected output, Testing instructions, Verification
requirements, optional Continuation (harness-generated), Harness notes (labelled as generated). Version `task-prompt/1`, hash stored on
the attempt record. `keepsRequestVerbatim` is the audit check.

## 5. Fallback

Tiers by failure scope: model/session -> same app other model, other provider, other app; provider/account/api-key -> other provider,
other app; application/unknown -> other app, other provider. Inside a tier: same level, then higher (closest), then lower. Same-or-higher
in any tier beats a lower level in an earlier tier. A lower level that still meets the minimum is taken automatically only if the drop is
one step, the task is not critical and the result is not more than one under the planned level; otherwise `needs-approval`. Nothing
meeting the minimum: offered with approval only, and never taken for a critical task even if "approved" (explicit per-task approval is
needed). Unavailable, quota-blocked and already-tried candidates are never picked; unknown quota sorts after known room.

Continuity payload: original request, approved prompt (text/hash/version), objective, completed, remaining, file changes, diffs
(truncated at 12 000 chars each), tests, session state, failed app/provider/model/scope/reason, workspace lease fence; hashed.
`renderContinuity` tells the next app to continue only the unfinished work.

## 6. Task state and safety

See `QUOTA_MANAGEMENT_REPORT.md` section 5 (`session/task-state.ts`): one lease per workspace with fencing token, idempotent attempts,
event de-duplication, RUNNING only with a live execution, COMPLETED only after verification.

## 7. Tests

All run from `packages/server` with `npx vitest run <files>`.

| File | Result |
|---|---|
| `tests/task-analysis.test.ts` (20: class, length rule, critical, brain bounds, prompt) | PASS |
| `tests/quota-fallback.test.ts` (34: selection, scopes, fit, ledger, fallback, continuity) | PASS |
| `tests/task-state.test.ts` (19) | PASS |
| `tests/task-runner.test.ts` (23: window, exhaustion, provider failure, model unavailable, session expiry, reset, approval, no duplicate run, stop) | PASS |
| `tests/flow-full.test.ts` brain tests (`-t brain`, 10) | PASS (full file earlier: 26 pass, 1 failed before the update below, 3 skipped real-Gateway legs) |
| router, router-session, ranking, quota-routing, window-scheduler(-router), purpose, recovery-flow, openclaw-brain, brief, flow-scratch, desktop-agent, cli-router, verify, bridge-flow | PASS |
| `tests/analyze-route.test.ts` | PASS |

Assertion change: `flow-full.test.ts` "the brain's level only picks the harness's level table" expected the brain's `easy` to replace a
`hard` rule rating ("advice taken"). That is exactly what Phase 8 forbids, so it now expects `hard` (stricter); a new test shows a
one-step brain raise is still followed. No assertion was loosened.

Final run (19 files: the five new/updated test files above, router, router-session, ranking, quota-routing, window-scheduler, window-scheduler-router, purpose, recovery-flow, openclaw-brain, brief, flow-scratch, desktop-agent, cli-router, verify): 19 files, 386 tests, all PASS. `flow-full.test.ts` re-run for the brain tests only after the update (10 PASS); the full file was not re-run end to end after the update (NOT RUN). `tsc --noEmit` on `packages/server`: clean except a pre-existing error in `src/benchmarks/types.ts` (another agent's area, seen earlier, absent in the last check).

## 8. Limitations / not done

- Update 2026-11-23: the live path is wired (details and evidence: `live/task-runner-live.md`). The live routed turn sends the structured prompt (`task-prompt/1`, request verbatim, `taskBrief` as a labelled section) and records its version/hash per attempt. The in-turn fallback uses `planFallback` (same level first; a significant drop after a durable stop, or on a critical task, gives AWAITING_APPROVAL), hands the next candidate the continuity text (only unfinished work) and records each attempt and fallback on the task. The task store is exposed at `GET /api/tasks`. `TaskRunner` itself is still not the live orchestrator: `ModelRouter.run` remains the loop, with `LiveTask` as the recorder.
- Still not done: no approve/resume endpoint for AWAITING_APPROVAL; transient limits (rate limit, busy) continue with the next candidate without asking even if it is a lower level (recorded as `downgrade`); continuity diffs are empty.
- Complexity rules are regex based and English-centred; the brain is the intended help for other wording.
- Usage estimates per class are assumed defaults (labelled), not measurements.
- `models.ts` line endings were normalised to LF during editing.
- Update 2026-11-25 (details and evidence: `live/product-gaps.md`): `POST /api/tasks/:id/{approve,resume,cancel}` and Approve/Resume/Cancel buttons in the Tasks tab now exist (the "no approve/resume endpoint" item above is closed); the approval request is also published in the session stream. Continuity `diffs` come from the harness checkpoints and the CLI guard snapshot, `sessionState` is `live`/`closed` for ACP agents (else `unknown`), and `remaining` also holds the unsatisfied request sentences and the verification failure text. The live path and `TaskRunner` share `scopeSnapshots`, `checkFit`, `planFallback` and the continuity builders; `TaskRunner` stays the orchestrator for the headless/analysis route only (why: product-gaps.md section 4). Still open: resume needs the task's original session; `sessionStatus` of a real ACP agent not exercised; RLVR trajectories are recorded only for turns that reach verification.
