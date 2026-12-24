# Time-window scheduling ("use it or lose it")

Some apps give a limited amount of time (Freebuff: a short session that starts on the first prompt;
others renew daily). Time not used inside a window is lost. The router therefore spends an open window
first, stays on it, and saves the task before it closes so the next model continues without losing work.

Code: `packages/server/src/router/window-scheduler.ts` (pure policy, takes `now`, no I/O),
wired in `router/router.ts`, `router/models.ts` and `model-pool.ts`.
Tests: `tests/window-scheduler.test.ts` (policy), `tests/window-scheduler-router.test.ts` (routers).

## Audit of the code before this change

Line numbers are of the files as they were before the edit.

1. **Windowed app first on every task: only in the old `Router.rank`.** `router.ts:340` and `:351` add +100 when
   `pool.spendFirst()` is true. But the ranker the session actually uses is `ModelRouter.rank`
   (`models.ts:200-310`); it never called `spendFirst`, so a windowed CLI agent got no priority there.
2. **The window never started from the real path.** `pool.noteUse()` (starts the clock) was called only from
   `Router.route` (`router.ts:397`), which runs for the last-resort "whole task" candidate. `ModelRouter.run`
   (`models.ts:340-440`) never called it, so `startedAt` stayed null and the window never ran down.
3. **A windowed agent without a one-shot mode (Freebuff) was only a last resort.** `model-pool.ts:402-408` deletes
   its models, so `ModelRouter.rank` has no per-model candidate for it. It appeared only as the `"#whole"`
   candidate with score -100 (`models.ts:307`), and only when direct file access is allowed.
4. **Expiry in the middle of a task.** The window timer (`model-pool.ts:611`) rests the agent, but `ModelRouter.run`
   keeps `state.current` for the rest of the task and only checks rests when it has no current model
   (`models.ts:~328`). The model kept being called until the provider refused, then the failure path built a
   handoff. Progress was saved only after the failure, and a step in flight was lost.
5. **Stale timer bug.** `expire()` (`model-pool.ts:617`) never checked that today's window had really started. A timer
   from yesterday (a 300 minute window started at 23:00 fires at 04:00) marked the NEW day's fresh window as used up
   and set the app aside. Fixed (see below).
6. **Elapsed time** was tracked from the first `noteUse` only; the model of "a used-up flag" had no remaining-time
   input to the ranking, so a task could start in a window with two minutes left.

## The policy in plain words

- A window has a length (data, never hard-coded), a kind, a start (the real first prompt), and a confidence.
  Kinds: `fixed-from-first-prompt`, `rolling`, `resets-at-local-midnight`, `resets-at-given-time`.
  A window that was never started is available in full: it starts on the first prompt, and the start is counted
  (`starts`). A daily window never extends past its reset (a window started at 22:00 with 300 minutes ends at midnight).
- **Order:** open windows first; among them a running clock before one not started yet; the one that ends soonest
  first; unstarted ones by the soonest reset. Then every unwindowed model in its own score order. Windows that cannot
  take the task go last; used-up windows are left out.
- **Sticky:** every model of the app used for the last task stays first while its window is eligible.
- **Fit:** a window needs `estimate + margin` minutes left. If it has less, it is not used, unless the task can be
  checkpointed (it can, through the handoff) and more than the margin is left.
- **Checkpoint:** before each step of a task, if the current app's window ends within the safety margin, the router
  builds the existing handoff (`noteHandoff`), rests the app until its window renews, re-ranks, and the next model
  continues from the saved state. No work is lost; the user sees "its time window ends in N min".
- **Unknown is never unlimited:** a window with no length or confidence `unknown` gets no priority, no promise, and
  no checkpoint; its remaining time is `null`.
- **Assumed length** (confidence `assumed`, the default for registry and user settings) doubles the margin.
- Apps without a window are not touched.

## Settings

| Setting | Where | Default |
| --- | --- | --- |
| Window length, kind, confidence, reset time | `ModelPool.setWindow(agentId, minutes, { kind, confidence, resetsAtMinuteOfDay })`; route `PUT` that already calls `setWindow(agentId, minutes)` | registry `quotaWindow.minutes`, daily at local midnight, confidence `assumed` |
| Estimated minutes per level | `Router.windowSettings.taskMinutes` (`DEFAULT_TASK_MINUTES`) | easy 2, medium 8, hard 20 |
| Caller's own estimate | `RouteState.estimatedTaskMinutes` (and `ModelRouter.rank(level, { estimatedTaskMinutes })`) | none: the table is used |
| Safety margin | `Router.windowSettings.safetyMarginMs` | 3 minutes (6 for an assumed window) |
| Whether progress can be saved | `Router.windowSettings.canCheckpoint` | true |

## Freebuff: the length is data

`app-registry.json` gives Freebuff `quotaWindow.minutes = 300`, its notes say "5 free hours a day in one-hour
sessions", while the user reports about one hour. Nothing here assumes either number: set the length that is true
for the account with `setWindow("freebuff", minutes)`. The registry value is only the starting point, with confidence
`assumed`.

## Limits

- A step already in flight is not interrupted: the checkpoint happens between steps, so the margin must be longer
  than the longest single step (a single attempt may take up to 6 minutes in `router.ts`).
- Checkpointing is real only if a handoff can be built (`hasWorkSoFar`); a task with no tool work has nothing to save
  and simply moves on.
- A rolling window's renewal (`renewAfterMinutes`, default its length) and a fixed window's renewal (24 hours after
  its start) are assumptions until the provider's real rule is entered.
- The elapsed time is Harness-Studio's clock from its own first prompt. Use made outside Harness-Studio (the app opened by hand) is not
  seen, so the real window may be shorter than computed.
- Freebuff has no one-shot mode, so it still runs only as the "whole task" candidate (or as an MCP worker), which is
  allowed only with direct file access. The window priority now applies there, but the way in is unchanged.
- No learned duration estimate: the estimate is an input.

## Other fixes in `model-pool.ts`

`expire()` ignores a timer that fires when today's window has not run its length; the day rollover clears the old timer;
`windowState()` notices an expired window even if no timer ran; `starts` counts real starts.
