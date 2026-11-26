# Fixes for the live end-to-end findings F1-F7

Evidence of the findings: `e2e-full-run.md`. All proof below is **mock / local-fixture** (stand-in agents, fake OpenClaw Gateway,
fake WSL/ACP programs, temp folders). **Nothing here was re-run live**: no real CLI, app or model got a prompt.

## What was done

| # | Fix | Where |
|---|---|---|
| F1 | Connecting (start, scan, retry, autopilot, re-added user commands) is read-only unless the agent is allowed. Allow-list `~/.harness/agent-consent.json`, empty at first; state `not tested` with a plain note. A prompt is allowed by `POST /api/router/connections/test {agentId, confirm:true}` (without `confirm` it only returns what the test will spend), by `POST /api/router/connections/command {allowPrompt:true}`, or by the persisted list. `GET/PUT /api/router/connections/consent` reads or withdraws it (a "no" also stops routing). A stored "connected" record of an agent never allowed is dropped on restart. The model pool's automatic tests follow the same list (explicit "test model" and "check paid" buttons are user actions and unchanged). Web: "Test connection" button with a confirm dialog. | `router/probe-consent.ts`, `router/connect.ts`, `context.ts`, `routes/router.ts`, `model-pool.ts`, web `RouterSection.tsx`, `routing/LiveTab.tsx`, `lib/api.ts` |
| F2 | The "whole task" last resort (and `Router.route` behind it) only uses agents with a proved connection, or an MCP worker that is pulling tasks, and that may edit files. The rejection says "no proved way in" (plus "not tested yet" where that is the reason). | `router/models.ts`, `router/router.ts` |
| F3 | A command the table knows gets the table's id (`opencode`, never `auto-opencode`); old records are moved. Where the help lists `run`/`exec`, `--prompt` ways are dropped. `FINDER_VERSION` 11 so results found with the old way are not kept. Definitions built only by probes keep the probed ways (with their `plannedId`) first. | `router/connect.ts` |
| F4 | The harness reads the plugin's diagnostics file by default (`.openclaw-harness-state/vci-router-failures.jsonl`, or `VCI_ROUTER_DIAGNOSTICS`) and matches long prompts on the 6000 characters the plugin was sent. | `context.ts`, `openclaw/causes.ts` |
| F5 | New cause `warming_up`: a timeout on the first real decision, after 2 minutes idle, or after "unreachable" is named so once, and the brain is re-warmed in the background (prompts take the rules at once meanwhile). A warm-up answered `unavailable` is no longer "ok"; a warm-up that times out keeps polling. The first real call gets the cold budget (40 s harness side). The plugin still caps one decision at 30 s. | `openclaw/service.ts`, `openclaw/causes.ts` |
| F6 | A recorded pid counts only if it is alive and its command line still names the program; otherwise the stack says so, drops the record, and never waits for it. | `scripts/stack.mjs` |
| F7 | What an agent changes with its own tools (snapshot comparison) is recorded on the routing decision and verified like harness writes: the detected test/build command runs, with up to 2 repair rounds. No detectable command: the task is `NEEDS_REVIEW` (unverified), no longer `not-applicable`. Brain `needs_information`: the router asks one question, runs nothing, the task is `SUSPENDED`; the next message answers it (the earlier request travels with it). "just do it" and similar skip the question; repair rounds and resumed tasks are never stopped. | `router/models.ts`, `router/router.ts`, `session/verify-turn.ts`, `session/live-task.ts`, `openclaw/service.ts` |

## Also fixed (from the WP3 report)

- `router/cli-text.ts`: gate-approved flags are passed as `approvedArgs`, so the runner no longer refuses them.
- Tests broken by the F10 environment allow-list: fake ACP agents take their log path as an argument; the fake WSL switches are
  handed over through the test's `deps` (the allow-list is unchanged).

## Changed existing assertions or test set-up

- `openclaw-causes.test.ts`: number of causes 6 -> 7 (`warming_up`).
- `connector-integration.test.ts`: `FINDER_VERSION` 10 -> 11.
- `scripts/stack.test.mjs`: injected dependency `alive(pid)` -> `info(pid)` (assertions unchanged; 3 tests added).
- `cli-leftovers`, `acp-brain`, `run-sandbox-wiring`: fixture set-up only, as above.

## Test results

Mock / local-fixture only, 2026-11-26, run under the heavy lock:

- `npx tsc --noEmit -p packages/server` and `-p packages/web` (web: before the later server-only edits): clean.
- ESLint on the touched server, web and test files: 0 errors (`scripts/` is ignored by the lint config).
- `node --test scripts/stack.test.mjs`: 11 passed.
- `tests/e2e-findings.test.ts` (new, 13 tests), plus connector-ways, connector-integration, cli-leftovers, acp-brain, run-sandbox*, cli-access-flags, openclaw-causes: 9 files, 123 passed.
- Broad related set (connect, router*, openclaw-*, model-pool, quota-*, task*, verify*, flow-full, flow-security, recovery-flow, live-quota-fallback, more-ways, autopilot, inventory*, bridge*, rlvr*, acp-*, cli-*, controls and others): 54 files passed, 1 skipped; 805 tests passed, 7 skipped. connector-ways was not part of this second set (it passed in the first).

## Open

- Not re-run live; the e2e run (HANDOFF section 7 item 6) is still to do on a rebuilt copy. `npm run build`, lint, full suites and web e2e were not run here.
- Existing users must allow each agent once (Test connection) before it is routed.
- A cold model whose first decision needs more than the plugin's 30 s cap still falls back to the rules for that prompt; it is only named and re-warmed.
- `needs_information` comes from the brain only: with the brain off or timed out, the rule router does not ask.
