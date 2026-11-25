# Quota management (Phase 9)

Extends `window-scheduler.ts` (time windows) and `availability.ts` (failure classification); neither is replaced.
Code: `router/quota-policy.ts`, `router/fallback.ts`, `session/task-state.ts`, `session/task-runner.ts`.

## 1. Scopes

`application | provider | account | model | session | api-key`. Not every limit is a model quota. `scopeOfFailure` reads the scope from
the availability state and documented wording:

| Failure | Scope | Sets aside |
|---|---|---|
| session expired / ended / too many sessions | session | nothing (new session) |
| billing, credits | account | whole provider |
| auth (key wording -> api-key) | account / api-key | whole provider |
| model named, per-model, capability mismatch | model | that model |
| context limit | model | nothing (another model with room) |
| quota with no owner named, unclassified | application | whole app (conservative) |
| rate limit | model | brief rest |

## 2. Snapshot and evidence

`QuotaSnapshot`: window, remaining requests/tokens, reset time, rate limit, concurrent sessions, session expiry, exhausted flag, evidence
(`provider-header | app-reported | observed | assumed | none`). Every figure is nullable: null means unknown, never unlimited. A reset time
is never invented. `QuotaLedger` turns only STATED limits plus observed usage into snapshots (fixed windows that start at a real first use;
a use after the end starts the next window); no stated limit gives no remaining figure.

## 3. Before start, during, on exhaustion

Before: `estimateUsage` (assumed per-class defaults, caller override wins) and `checkFit` over the application/provider/model snapshots with
a safety margin (default 3 min, from the window scheduler). Result `yes | no | unknown`: used-up, too few requests/tokens, expired session,
full concurrency or a window ending inside the margin block; a limit shorter than the task sets `checkpointBy` (and blocks if progress
cannot be saved); no known figure gives `unknown` (conservative: candidate sorts after known room, progress is checkpointed).

During: the executor gets `ctl.progress` (idempotent checkpoint) and `ctl.checkpointDue()` (true once `checkpointBy` is reached).

On exhaustion (`TaskRunner`): record the real failure and scope on the attempt; mark the ledger and rest the right key via `Router.rest`;
check whether the old session is still live (`sessionStatus`), collect the completed output, stop a live old session (`stopSession`), end the
attempt (lease released), build the continuity payload, `planFallback`, record the fallback, then run the next candidate with only the
remaining work. Nothing eligible: task SUSPENDED with saved state; significant quality loss: AWAITING_APPROVAL.

## 4. Fallback

See `ROUTING_AND_FALLBACK_REPORT.md` section 5.

## 5. Task state and audit (`session/task-state.ts`)

Record: task id, attempts (attempt id, execution id, app, provider, model, effort, session id, connection method, quota snapshot, prompt
version/hash, state, failure, lease fence), events (de-duplicated by id), completed/remaining, file changes, tests, fallback history, final
verification. Persisted atomically (temp + rename); a torn or foreign file is ignored.

Invariants, each tested:
- RUNNING only with a live execution registered in this process; a persisted RUNNING becomes INTERRUPTED on load; `displayStatus` shows INTERRUPTED when the execution vanished.
- COMPLETED only through VERIFYING with `pass` or `not-applicable`; unverifiable change -> NEEDS_REVIEW; failing -> FAILED.
- One lease per workspace with a fencing token; a second executor is refused while live; an expired lease can be taken over and the stale holder is fenced out (`mayWrite`, `heartbeat`).
- Same idempotency key starts nothing twice; a task never has two live attempts; checkpoints, events and fallback records merge without duplicates.

## 6. Tests (simulated fixtures only, no real quota or app)

| Scenario | Test | Result |
|---|---|---|
| one-hour window near its end skipped, used again after reset | `task-runner.test.ts` | PASS |
| request exhaustion by ledger blocks app; window rolls over | `quota-fallback.test.ts`, `task-runner.test.ts` | PASS |
| window shorter than task: checkpoint before end, hand over | `task-runner.test.ts` | PASS |
| quota exhausted mid-task: collect, stop old session, resume remaining only | `task-runner.test.ts` | PASS |
| provider failure (billing) -> other provider; model unavailable -> same app other model | `task-runner.test.ts` | PASS |
| session expiry: not stopped, no rest, session scope | `task-runner.test.ts` | PASS |
| all candidates fail -> SUSPENDED, recoverable, never RUNNING | `task-runner.test.ts` | PASS |
| two runs on one workspace / same task id: second refused, nothing runs twice | `task-runner.test.ts`, `task-state.test.ts` | PASS |
| restart: RUNNING -> INTERRUPTED, recoverable | `task-state.test.ts` | PASS |
| unknown quota: conservative `unknown` fit | `quota-fallback.test.ts` | PASS |

Final run of the broader existing suites is listed in the routing report.

## 7. Limitations

- No real provider headers are parsed here (that stays in `availability.ts`/`providers`); the ledger uses stated limits and observed usage.
- Update 2026-11-23: `context.ts` creates the task store and a `QuotaLedger` (`ctx.quota`). The live path reads the ledger before a routed turn (`checkFit`: `no` is demoted, `unknown` stays conservative), records a scoped failure into it on a limit, rests the right key, saves a checkpoint on the task and passes the continuity payload to the next candidate (see `live/task-runner-live.md`). `TaskRunner` is still not called by the live path (`ModelRouter` and `LiveTask` do the work).
- Still not true: the ledger has no stated limits in production (nothing calls `setLimit`, no provider headers are parsed), so live pre-start fits are mostly `unknown`; the UI does not show tasks; there is no approval/resume endpoint.
- Session status and stopping are injected callbacks; per-app implementations (desktop/CLI) are not provided by this phase.
- Per-class usage estimates are assumptions, labelled `assumed`.
- Lease liveness is per process; a second server process on the same workspace would rely on lease expiry (TTL 120 s default).
- Update 2026-11-25 (details and evidence: `live/product-gaps.md`): the ledger now gets figures in production. (a) Documented provider response headers (Anthropic `anthropic-ratelimit-{requests,tokens}-*`, OpenAI-style `x-ratelimit-*`, `retry-after`) are parsed in `packages/providers/src/rate-limit.ts` and delivered through the optional `onRateLimit` hook of the adapter call path into `QuotaLedger.observeRateLimit` (evidence `provider-header`, valid until the header's own reset). (b) The user's `maxTokensPerDay` becomes an `assumed` 24 h account limit. (c) App-registry `quotaWindow` entries become application window limits at start (`app-reported` when verified, else `assumed`). Unknown stays unknown: CLI and desktop apps send no headers, and a token-less CLI reply counts no tokens. Tested with stubbed headers only (no real provider call); no quota display was added to Routing -> Live.
