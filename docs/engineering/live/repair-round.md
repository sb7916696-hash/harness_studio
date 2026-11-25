# Work package A: same-agent repair round (2026-11-25)

Result classes: every test is "mock" (stand-in streams and runners: proves wiring and policy). Nothing here is live evidence about a real app.

## What was done
- `router/repair.ts` (new): `withRepair` wraps one step. An intent-only reply (intent-guard) or an empty reply is NOT passed to the router's fallback at once:
  the SAME agent gets up to `ModelRouter.repairRounds` (default 2) corrective rounds. The corrective prompt is built by `buildRepairPrompt`
  (template `task-prompt/1`, sha256 via `hashText`), says exactly what was missing (no tool call, no edit / empty reply), and is sent with what the agent said.
  Only after the budget is spent (or policy refuses) does the original failure reach the fallback.
- Policy before each round (`ModelRouter.repairHooks`): never for small talk, not while the model is resting, not past the user's token limits,
  not when its known quota says "no" (`fitOf`). Each round counts as one more request on model, application and account in the quota ledger.
- Record: `RouteLive.repairRound` -> `LiveTask.repairRound` writes a `repair-round` task event per round (`kind`, `sameAgent: true`, round/of, missing text,
  promptVersion, promptHash); `LiveTask.repairRoundsUsed()` gives the count. Rounds are also shown in the stream as thinking lines.
- `router/intent-guard.ts`: exported `INTENT_ONLY_PREFIX`, optional `said` sink (what the agent said). Behaviour of the guard itself is unchanged.
- Approval flags: `router/approval-gate.ts` `gateApproval` applies a cookbook flag only if `wayMayAct(way)` AND the user allowed direct file access AND
  (for `risk: high`) `ModelRouter.consentHighRiskApproval` is true; the lowest-risk option is preferred. `cliTextStream` calls `launch.approvalGate` once when
  the reply matches the cookbook approval pattern, then at most one fresh call with the flag.
- Tests: `packages/server/tests/repair-round.test.ts` (11, pass), existing `connector-ways.test.ts` and `live-task.test.ts` still pass.
  High-risk flag blocked without consent; read-only way never gets a flag.

## Open
- Not repaired here by design: quota/auth/rate failures (router fallback), failed verification (own loop in `session/task-runner.ts`). Agents on the `acts`
  path (judged by the real diff) get no intent repair.
- `ModelRouter.approvalOptions` has no source yet (the help-derived options live in connectors/ and connect.ts, which are not mine): until something sets it, no
  approval flag is ever applied (safe default). `consentHighRiskApproval` is also not yet bound to a user setting.
- RLVR `repairRounds` (manager/rlvr-hook, not mine) does not yet add `LiveTask.repairRoundsUsed()`.
- `npx tsc --noEmit -p packages/server` (run once): my files are clean; remaining errors are in `session/rlvr-export.ts` (178), not mine.
- No live run with a real agent was made.
