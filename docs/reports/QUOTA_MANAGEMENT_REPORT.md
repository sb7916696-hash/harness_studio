# QUOTA_MANAGEMENT_REPORT

Written 2026-11-16 from `docs/QUOTA_AND_ROUTING.md`, `docs/engineering/WINDOW_SCHEDULING.md`, `packages/server/src/router/availability.ts`,
`window-scheduler.ts` and `packages/server/src/outcomes/`. Nothing was run for this report.

## What is built

- Availability states: BUSY, RATE_LIMITED, QUOTA_EXHAUSTED, BILLING_REQUIRED, AUTH, CAPABILITY_MISMATCH, CONTEXT_LIMIT. DEGRADED,
  CONNECTION_FAILED and UNKNOWN are **not** separate states (a dropped connection counts as BUSY; unknown errors rest 10 minutes, doubling).
- Decided only from HTTP status, adapter error kind, reset headers or documented wording, never from what a model wrote.
- Every wait says whether its time was read from the provider (`provider`) or assumed (`assumed`), shown in the app.
- Reset times read from OpenAI/Groq, Anthropic, OpenRouter headers, `Retry-After`, "try again in" text and Google `retryDelay`.
- Whose limit: account-wide for billing and auth; per-model otherwise, escalating to the provider if a second model runs out within 10 minutes.
- No endless retries: each model once per prompt; at most 3 transient retries inside a model call, only before any output.
- User caps: paid use off by default, local-only mode, tokens per task, tokens per day. There is no money cap (no price table).
- Time-window scheduling for apps with a limited session (spend the open window first, save the task before it closes).
- Outcome ledger and reliability tie-break (`outcomes/`, 14-day half-life): a tie-breaker only, the deterministic score stays authoritative.
- The router's error classifier was fixed for sign-in and used-up-allowance phrasings, with regression tests.

## Evidence

`quota-routing.test.ts` (24 `it(` lines; `docs/QUOTA_AND_ROUTING.md` also names a `reset-hints.test.ts`, which is not in `packages/server/tests/`), `window-scheduler.test.ts` (17), `window-scheduler-router.test.ts`,
`outcomes.test.ts` (13). The recorded full server suite is 44 files / 460 tests passed (earlier run, not repeated for this report).

## Not verified or not built

- Midnight-reset rules for OpenRouter (UTC) and Google (Pacific) come from public documentation, not checked against a live account, and are
  off by an hour across daylight-saving changes.
- Reset headers of other providers are not read. CLI agents rarely give reset times; their errors are classified from text only.
- No live quota reading from any application's own usage page. Quota data is inferred from failures, never invented, but also not proactively known.
- New states and limits are not shown in the UI yet (API only), and the UI is being rebuilt.
- The VCI model does not interpret errors: its error class accuracy is 67% to 78% on run C, so the deterministic classifier is kept.
