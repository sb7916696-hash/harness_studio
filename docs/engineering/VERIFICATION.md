# Verification, the outcome ledger and the task report

A ledger "pass" used to mean only that the router accepted an attempt. Now, after a routed turn that **changed files**, the harness
verifies the change with the project's own check, gives the model up to two repair rounds, records the verified result, and ends
the turn with a task report. Code: `router/verify.ts`, `router/task-report.ts`, `session/verify-turn.ts`,
`outcomes/turn-scope.ts`, wired in `SessionRuntime.runRouted` (`session/manager.ts`).

## 1. Which command

First match wins, nothing is guessed:

1. **Override**: `verifyCommand` (one line, at most 500 characters) in the folder's `.harness/settings.json` (only when the folder is
   trusted), else in the user's `~/.harness/settings.json` (`verifyCommands[<workspace path>]` beats the global `verifyCommand`).
   `verifyTimeoutMs` (1 000 to 600 000, default 180 000) is read the same way. An invalid value is ignored with a note in the report.
2. `package.json` scripts: `test` (the npm "no test specified" stub does not count), then `typecheck` / `type-check` / `tsc` /
   `check-types`, then `build`, then `lint`. Run with npm, pnpm or yarn according to the lockfile.
3. `pytest.ini`, `tox.ini` or `pyproject.toml`: `python -m pytest -q`.
4. `Cargo.toml`: `cargo test`. `go.mod`: `go test ./...`.
5. A `Makefile` with a `test:` target: `make test`.
6. Gradle / Maven wrappers: `gradlew test` / `mvnw test` (`.bat` / `.cmd` on Windows).

Nothing found: the result is **`unverified`**, said plainly in the report.

## 2. How it runs

Through the harness's own Bash tool, behind the session's permission engine (`harnessExec`). A verification is a command the agent
could have run, so it follows the same rules: a mode that needs approval raises the normal approval request (the turn shows as
working until it is answered), an auto mode runs it, a deny rule or plan mode refuses it. A refusal means it never ran: the result
is `unverified`, not `fail`. It runs in the workspace with a hard timeout (a timeout is a `fail`), is abortable (stopping the turn
stops it and kills the process tree; the result is `unverified`), and keeps the last 4 000 characters of output with secret shapes
redacted (`browser/selection-payload.ts` `redactText`), the exit code and the duration.

## 3. Repair loop

Verify once. If it fails and fewer than 2 repair rounds were used, the failure goes back in the **same session** as the next step:
`Verification failed: <command> exit N: <tail>. Fix it.` (a timeout says `timed out`), then verify again. Stop after 2 rounds. The
router picks the model for each step by its own rules, so the repair may land on another model.

## 4. Outcome ledger

`outcomes.jsonl` rows have an optional `verified: boolean` (old rows and `POST /api/outcomes` work without it):

| situation | row |
|---|---|
| no file changed | as before: the router's own pass, no `verified` |
| verification passed | `pass`, `verified: true` |
| files changed, nothing could verify them (no command, refused) | `pass`, `verified: false` |
| verification failed after the repair rounds | `fail`, `errorClass: verify-failed`, `verified: true` |

Within a turn the router's passes are parked (`outcomes/turn-scope.ts`, an `AsyncLocalStorage` scope) until the verdict, then written
once, one row per model. A model whose change had to be repaired by a different model is recorded `verify-failed`; a model that
repaired its own work gets the final verdict. Failed attempts (quota, busy, errors) are written at once as before.

`outcomes/reliability.ts`: an unverified pass weighs **0.5**, a verified pass (and an old row) **1**; failures keep their per-class weights
(`verify-failed` is a full failure). The tie-break and `performance/aggregate.ts` read only `result` and `errorClass` and need no change.
The Outcomes tab shows a small `verified` / `unverified` badge on each row.

## 5. Task report

An ordinary assistant text part at the end of every routed turn that changed files. Deterministic (no model call), secrets redacted:
session title (`router/purpose.ts`), app / model / effort / level (and native or bridge) from the decision log, the files changed (from
the checkpoints the harness takes before each of its own writes, compared with the files now), the verification command and result
(with the tail on a failure), the repair rounds, and any handoffs.

## 6. Rests and cooldowns persist

`Router.useRestFile` keeps rests in `<userHome>/.harness/router-rests.json`: written atomically on every change, expired entries dropped
on load, a torn or foreign file ignored, and only rests (`key`, `until`, `reason`, a known availability `state`) are ever written.
A model that hit its daily limit is not asked again after a restart. The daily window state already lives in `model-pool.json`.

## 7. Sign-in and quota wording

When every way of an agent fails and its own error is about the account (not signed in, login, sign in, OAuth, authentication, a missing
or invalid API key or token, unauthorized, 401) the connection state is **`needs sign-in`** with the agent's own short message; the
Live tab says what to do. `availability.ts` reads plain phrases such as "usage limit", "limit for today", "daily limit" and "quota
exceeded" as a used-up allowance (`QUOTA_EXHAUSTED`), "out of credits" as `BILLING_REQUIRED` and "too many requests" as `RATE_LIMITED`:
none is "busy".

## Not covered

- Only changes the harness itself writes are seen (Write / Edit through the checkpoint). A file a command changed through Bash, or an
  agent with direct file access, is not in the file list, so such a turn is not verified by this path.
- Tests: `tests/verify.test.ts`, `tests/verify-persist.test.ts`, and `tests/flow-full.test.ts` section G (real harness, stand-in agent).
