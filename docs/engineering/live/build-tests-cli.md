# CLI agents asked to build a project through the harness (2026-11-27)

Driver: `node scripts/live/build-project.mjs --app <id> --task website|application --minutes 12`. Results: `docs/engineering/live/data/build-project/`.
Labels: LIVE (real app, real provider), LOCAL-FIXTURE, MOCK, NOT TESTED. One build prompt per attempt; commands the model asks to run are denied.

## Results

| App | Connection | website | application | Time | Root cause | Fixed or open |
|---|---|---|---|---|---|---|
| opencode 1.19.5, attempt 1 (LIVE) | CLI-ACP, deepseek-v4.1-flash-free, 540 s (the `serve` way spent 300 s on a prompt OpenCode never started, then ACP) | FAIL `no-files`, 250 s | not run | 250 s (build) | Both free models called OpenCode's own `write` tool although told to reply with commands; Harness-Studio refused each one and then judged the reply "no tool call". The whole file content was in the refused requests (B-4). Live activity: first line after 3 s, longest silence 241 s (the one-model-answer wait; this run was built before B-1). | B-4, B-5 fixed |
| opencode, attempt 2 after fixes (LIVE) | CLI-ACP, deepseek-v4.1-flash-free; 177 s to connect (serve way: "Free usage exceeded" on 3 Zen models, 1 never started, given up at 49 s by B-5; ACP proof 35 s) | **PASS** (4 files, independent check passed) | see below | 39 s build, 221 s total | Passed through B-4: Beam Free used its own `write` four times; Harness-Studio took each over as its own Write. Live activity: first line 3 s, longest silence 24 s. `npm test` verification denied by the test. | fixed (LIVE) |
| opencode application, 17:30 (LIVE) | none: connect timed out at 15 min (serve: Zen "Free usage exceeded"; ACP: no answer 302 s, then ECONNRESET) | PASS earlier | NOT TESTED (no build prompt sent) | 955 s | Zen free allowance used up on the serve way; unstable network. | re-run |
| opencode application, attempt 1, 18:55 (LIVE) | CLI-ACP, 478 s to connect (ACP proof alone 275 s) | PASS earlier | FAIL `no-files` | 24 s build | Beam Free tried only its own `mkdir -p src`, was refused and ended the turn with reasoning only ("Let me write them"). Harness-Studio showed that reasoning as the answer, so no repair and no handover (B-6). Live activity: first line 3 s, longest silence 15 s. | B-6 fixed; re-run below |
| opencode application, attempt 2 after fix (LIVE) | CLI-ACP, proof from 8 minutes earlier reused (no new test prompt), 45 s to start | PASS earlier | **PASS** (src/expenses.js, src/cli.js, README.md; independent check passed; report lists 3 files) | 49 s build, 95 s total | Same Beam Free: used its own `write` (twice for cli.js: the last one counted), taken over by B-4. Live activity: first line 3 s, longest silence 15 s. | fixed (LIVE) |

## Harness bugs found

| # | Bug | Fix | Test |
|---|---|---|---|
| B-1 | A long reply over ACP or OpenCode's server showed nothing while it arrived (message chunks and polls produced no event), so the user saw silence and the 150 s stall guard could stop a working agent. | `acp-brain.ts`, `opencode-server.ts`: "working, N characters of output so far" every 10 s, only when more arrived (a hung call stays silent). | `tests/cli-progress.test.ts` (LOCAL-FIXTURE/MOCK) |
| B-2 | While connecting, tried ways were recorded only at the end: minutes with no sign of progress. | `connect.ts` records each failed way as it happens (state `testing`). | seen LIVE in the opencode run |
| B-3 | With the provider unreachable (`getaddrinfo ENOTFOUND opencode.ai`, real network drop) all 7 tries ran (11 min) and the result was "no way found". | `connect.ts`: stops after two tries that cannot resolve or reach the host; state `busy`, "could not be reached". | `tests/connect.test.ts` (MOCK) |

| B-4 | ACP: models that use their own write tool (both OpenCode free models, LIVE) were refused and the step then failed as "no tool call", although the refused request held the whole change. | `acp.ts` reports refused requests; `acp-brain.ts` `proposedCommands`: a refused file edit (diff content or path/content input) inside the workspace, with a tool Harness-Studio offered in that step, becomes Harness-Studio's Write/Edit (its permissions and checkpoints). Plan mode, outside paths, secret files, unclear edits and commands stay refused. CLI agents only. | `tests/acp-brain.test.ts` (LOCAL-FIXTURE) |
| B-5 | OpenCode's server accepted a prompt (an OpenRouter free model) and never started it: no assistant message, session not busy. Harness-Studio waited the full 300 s. | `opencode-server.ts`: given up after 45 s idle with no answer begun; `connect.ts` then tries the next free model. | `tests/cli-progress.test.ts` (MOCK server) |

| B-6 | ACP: a turn that ended with reasoning only was taken as the reply (`takeOutput` used the thoughts), so a step with nothing done ended the task. | `acp.ts`: thoughts count only for `<tool_call>` commands written in them; otherwise the answer is empty and the router repairs or hands over. | `tests/acp-brain.test.ts` (LOCAL-FIXTURE) |

## Findings in files this task does not own

- `saveCheckpoint` (`packages/harness/src/sessions`) persisted only the first file of a turn (seen LIVE: 4 files written, task report said "Files changed (1)"). FIXED by the coordinator.
- Note on the driver: until 19:10 it called `connectAll` with one agent, which drops the other saved connections in `~/.harness/cli-connections.json` (the app proves them again at its next start). Now it calls `connect` for the one agent.

## Run log

- 15:33 opencode website: attempt cut off with the agent session while connecting; no result, no build prompt sent.
- 16:20 opencode website: NOT CONNECTED, network down (`ENOTFOUND opencode.ai` on all 7 tries, 672 s). No prompt reached the provider; led to B-3.
- 16:51 opencode website (build attempt 1): connected over ACP after 628 s total, build prompt sent, `no-files` (see table).
