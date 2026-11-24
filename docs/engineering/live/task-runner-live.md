# Live path: structured prompt, quota ledger, scoped fallback with continuation (2026-11-23)

Branch recovery/stabilise. Edited: router/{models,router,prompt-builder,index}.ts, session/{manager,live-task,task-state}.ts, context.ts, and the new test `packages/server/tests/live-quota-fallback.test.ts`. Nothing else.

## What changed (class: IMPLEMENTED and TESTED through the real live path, stand-in agents only)

| Behaviour | Where | Evidence (tests/live-quota-fallback.test.ts unless noted) |
|---|---|---|
| A. Each attempt is sent the structured task prompt (`task-prompt/1`): request verbatim in `<<< >>>`, the `taskBrief` in its own labelled "Harness working rules" section, any continuation labelled "harness-generated". The user message itself is untouched. | `ModelRouter.run` builds `buildTaskPrompt` per attempt; `prompt-builder.ts` got an optional `harnessRules` section (version unchanged, default output identical). | Test A: the agent receives the verbatim block; sha256 of the reminder text actually sent equals `attempts[0].promptHash`; `Decision.prompts[]` and a decision note carry version, hash and `verbatim:true`. |
| A. The task attempt records the real prompt version/hash, app, model, transport and quota snapshots. | `RouteLive.attemptStarted` -> `LiveTask` -> new `TaskStore.annotateAttempt` | Tests A and C (two different hashes). |
| B. Before a routed turn: ledger snapshots (application, provider, model), `checkFit` with `estimateUsage(class)`. `no` is demoted behind alternatives, `unknown` ranks after `yes`; nothing is invented. | `ModelRouter.fitOf` and the pre-start block; `ctx.quota` (QuotaLedger created in context.ts) | Test B: a stated limit that is used up puts gemini-cli first and codex is never started; `Decision.quotaChecks` shows it. With no figures the order is unchanged (all `unknown`). |
| B. On a limit mid-task: scope read (`scopeOfFailure`), ledger `markExhausted` at the scope the router really acted on, the right key rested (`restKeyFor`; wider only for explicit account/api-key/provider wording). | `ModelRouter.run` failure path | Test C: ledger snapshot exhausted/observed, `codex/a-1` resting, the next turn avoids it. |
| B. Checkpoint on the task (completed, remaining, file changes from the manager's checkpoint marks, tests) and the continuity payload (`buildContinuity`/`renderContinuity`) handed to the next candidate. | `continuityFor`, `LiveTask.attemptFailed` -> `TaskStore.checkpoint` | Test C: B's prompt has "Continue ONLY the unfinished work", a `### Completed` entry for hello.txt, the failed app and reason, the request verbatim; the harness performed exactly 1 Write; the task has a `checkpoint` event, completed and fileChanges. |
| B. Every fallback attempt is its own attempt; fallback history has tier and continuity hash; ending attempt N and beginning N+1 happen in one synchronous step, so no other execution can take the workspace lease. | `LiveTask.attemptFailed` | Test C: 2 attempts (EXHAUSTED, COMPLETED), 1 fallback (tier `downgrade`, balanced to fast), continuity hash equals `Decision.prompts[1].continuityHash`, new executionId and higher lease fence, lease free afterwards. A failure before any work gives the next app the whole task with no continuation (test C2). |
| B. Downgrade policy (`planFallback`). Same-or-higher level is moved first when the queue head would be a downgrade; a significant drop after a durable stop (quota/billing) or on a critical task gives AWAITING_APPROVAL and a message, and nothing is started. | `planNext` and the failure path | Test D: strong app exhausted, only a fast one left: task AWAITING_APPROVAL, gemini-cli never started, work saved, `Decision.approval` set. |
| C. Status honesty | existing invariants plus the new paths | RUNNING only while an execution is live; COMPLETED only after verification (tests C, D, live-task.test.ts). |

## Decisions worth knowing
- Transient limits (RATE_LIMITED, BUSY, plain failures) do NOT ask approval: they clear in minutes and the existing router-session tests require continuing. The drop is still recorded as tier `downgrade` and printed ("Downgrade: ..."). Durable exhaustion/billing or a critical task asks.
- A `needs-approval` plan with a drop of 0 levels (nothing available reaches the task minimum, but nothing is lower than the failed app) is not an approval case; the existing "Quality: no connected model reaches the minimum" note covers it.
- An unowned quota stays the model's own until a second model of the provider fails (existing graduated policy). The ledger mirrors what the router rested, not the conservative whole-app reading of `scopeOfFailure`.
- The legacy `<handoff>` note is still sent as well as the continuation (an existing flow-full test asserts it), so the two overlap.

## Tests (packages/server, `npx vitest run`)
- `tests/live-quota-fallback.test.ts` (new, 6): PASS.
- Regression, 24 files / 449 tests: router, router-session, ranking, flow-scratch, quota-routing, quota-fallback, window-scheduler(-router), recovery-flow, live-task, task-runner, task-state, task-analysis, analyze-route, desktop-agent, brief, openclaw-brain, cli-router, verify, purpose, outcomes, verify-persist, bridge-flow, live-quota-fallback: all PASS.
- `flow-full.test.ts` without the real-Gateway block: 25 PASS, 3 skipped. The block "F. the REAL OpenClaw Gateway" turns on by itself when 127.0.0.1:18890 answers. In one early run it did, and its 3 tests FAILED (`openclaw.lastResult` null, the brain was not consulted). It was not re-run and I did not establish whether that predates my change; its assertions concern the brain, not routing or prompts. UNVERIFIED.
- `tsc --noEmit` in packages/server: clean.

## Still NOT done
- No endpoint or UI to approve a downgrade or resume an AWAITING_APPROVAL/SUSPENDED task (`approvedDowngrade` is never set; `TaskStore.recoverable` exists but the live path never calls it).
- The ledger gets stated limits only from callers of `setLimit` (none in production yet) and provider headers are not parsed into it, so live pre-start checks are mostly `unknown`.
- Continuity `diffs` are empty and `sessionState` is `unknown`; "remaining" comes from the handoff's pending/next actions (often empty, and the text then tells the app to check the objective against the workspace). Session stop/status for desktop/CLI apps is not provided.
- Only in-turn fallback is covered; cancel and restart mid-attempt keep the existing STOPPED/INTERRUPTED handling.
- The whole-task agent candidate (`Router.route`) keeps its own internal fallback and is recorded from decisions as before.
- Not touched (other owners): acp.ts, openclaw/**, browser/**, web, scripts/stack.mjs, cli-control/cli-text/transports/pty-agent/opencode-server.
