# Tasks UI (Settings → Routing → Tasks)

## What was added
- `packages/shared/src/extensions.ts`: Zod DTOs `TaskStatusSchema`, `TaskViewSchema`, `TasksResponseSchema`, `TaskDetailSchema`, `TaskDetailResponseSchema` and types `TaskView`, `TasksResponse`, `TaskDetailResponse`. Shared rebuilt with `npm run build -w @harness-studio/shared`.
- `packages/server/src/routes/tasks.ts`: both routes now validate their output with those schemas (no other change). Note: the e2e uses the already built server `dist`, which still has the unvalidated route; `tsc --noEmit` on the server shows only the existing `src/acp.ts` syntax errors, none in tasks.ts.
- `packages/web/src/lib/api.ts`: `api.tasks(limit)` and `api.task(id)`.
- `packages/web/src/components/routing/TasksTab.tsx` (new) and a `Tasks` tab in `RoutingSection.tsx`.
- Mounting fixes (the Routing screen was unreachable in the recovered tree): `SettingsDrawer.tsx` now has a `router` section (button label "Routing", testid `settings-tab-router`) rendering `RoutingSection`; `RoutingSection` now also lists the existing `AutopilotTab` (testid `routing-tab-autopilot`).
- Refresh: list and open detail poll every 5 s (same pattern as OutcomesTab) plus a Refresh button (`tasks-refresh`). No new realtime infrastructure.

## Display
List, newest first: status badge, complexity, attempts count, fallbacks count, `verification: <status|none>`, request excerpt (2 lines), created time. Click a row to open the detail section: note (suspended / awaiting approval / interrupted reason), attempts (state, app, provider, model, effort, connection, start to end times, failure), fallbacks (from → to, tier, reason), completed / remaining work, file changes, tests, final verification, events timeline.

Status labels and tones (green only for COMPLETED):
| Status | Tone |
|---|---|
| PLANNED, CANCELLED | neutral |
| RUNNING, CHECKPOINTED, VERIFYING | accent (blue) |
| SUSPENDED, AWAITING_APPROVAL, INTERRUPTED, NEEDS_REVIEW | warn (amber) |
| COMPLETED | ok (green) |
| FAILED | danger (red) |

The status shown is the server's `displayStatus`, so a persisted RUNNING/VERIFYING record with no live execution arrives as INTERRUPTED.

Test hooks: `routing-tab-tasks`, `routing-tasks`, `task-row` (`data-status`), `task-status`, `task-request`, `task-attempts-count`, `task-fallbacks-count`, `task-verification-status`, `tasks-refresh`, `tasks-empty`, `task-detail`, `task-detail-request`, `task-note`, `task-attempt`, `task-fallback`, `task-work`, `task-file`, `task-test`, `task-verification`, `task-event`, `task-detail-close`.

## Evidence
- `cd packages/web && npx tsc --noEmit`: clean. `npm run build -w @harness-studio/web`: OK.
- `node packages/web/tests/e2e/tasks.mjs` (new, free port, real server): **PASS, 33 assertions**. It seeds a real `task-state.json` in the server's temp data dir, so the real routes are exercised, and checks: newest first; all statuses (persisted RUNNING and VERIFYING show INTERRUPTED, no task shows RUNNING); only COMPLETED is green; row summary; full detail (attempts, fallback, work, files, tests, verification, events, note); a second phase where the API answers RUNNING and the UI shows it accent, not green, not completed; no sideways overflow at drawer width and at 390 px; axe (critical/serious) clean; no page errors.
- `settings.mjs` PASS (34), `performance.mjs` PASS (38) after the SettingsDrawer change.
- `autopilot.mjs`: it was failing before my work because the Router and Autopilot tabs were not mounted. With them mounted it now passes every text check and fails only at the consent toggle ("Clicking the checkbox did not change its state"): that test mocks GET /api/autopilot with a fixed `desktopConsent: false`, so the controlled checkbox reverts after the refresh. This is a pre-existing test/component interaction, outside the Tasks scope, not changed.
- Screenshots (outside the repo): `C:\Users\sb791\AppData\Local\Temp\vel-e2e-tasks-shots\tasks-desktop.png`, `tasks-390.png`.

## Update 2026-11-25: actions
The task detail has Approve (AWAITING_APPROVAL), Resume (SUSPENDED, INTERRUPTED, CHECKPOINTED) and Cancel buttons with test ids `task-approve`, `task-resume`, `task-cancel`, `task-approval-request`, `task-action-result` (`data-ok`), backed by `POST /api/tasks/:id/{approve,resume,cancel}`. `node packages/web/tests/e2e/tasks.mjs`: PASS, 39 assertions. Details: `product-gaps.md` section 1.
