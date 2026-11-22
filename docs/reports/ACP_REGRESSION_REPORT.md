# ACP_REGRESSION_REPORT

Written 2026-11-16 from `docs/vci-brain/EXISTING_ACP_IMPLEMENTATION.md`, git history and `git diff` of the ACP files. The diff was read-only;
no tests were run for this report.

## What was checked

The ACP audit (2026-11-12, commit `9d8425b`) said no ACP code was changed. This report compared the three ACP files with that commit:

| File | Change since `9d8425b` |
|---|---|
| `packages/server/src/acp.ts` | none |
| `packages/server/src/router/acp-registry.ts` | none |
| `packages/server/src/router/acp-brain.ts` | +19 / -1 lines, commit `a71a1d2` ("per-task session and file isolation") |

The only change to `acp-brain.ts`: each live ACP session now gets a harness-owned sandbox directory (config, history files, TEMP), removed
when the session closes. The session is still created by `session/new`; the harness never loads, resumes or lists the user's own sessions.
So "ACP untouched" is true for the protocol client and the registry, but not for the live-session layer.

## Evidence that ACP still works

- ACP tests: `acp-brain.test.ts`, `acp-registry.test.ts` (4), `connect.test.ts` (13).
- The recorded full server suite passed (44 files, 460 tests) after these changes. It was not re-run for this report.
- Live ACP connections on 2026-11-09, before the isolation commit: Copilot CLI, Antigravity and Mistral Vibe connected over ACP; Agy ran a
  real project end to end (`PROJECT_STATUS.md`).

## Not verified

- No before-and-after live ACP run exists for the isolation change; the live results above predate it.
- No ACP test exercises the OpenClaw or VCI path, because the routing brain only advises and does not touch ACP code.
- The prompt's "three implemented ACP phases" and an "existing VCI plugin" were not found anywhere in the repo or the OpenClaw checkout
  (`EXISTING_ACP_IMPLEMENTATION.md`, `EXISTING_OPENCLAW_AUDIT.md`).
- Gemini CLI, Qwen Code, Hermes and others were not connectable on 2026-11-09 for reasons outside ACP code (sign-in, withdrawn model, no `initialize` reply).
