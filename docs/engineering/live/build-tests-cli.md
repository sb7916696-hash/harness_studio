# CLI agents asked to build a project through the harness (2026-11-27)

Driver: `node scripts/live/build-project.mjs --app <id> --task website|application --minutes 12`. Results: `docs/engineering/live/data/build-project/`.
Labels: LIVE (real app, real provider), LOCAL-FIXTURE, MOCK, NOT TESTED. One build prompt per attempt; commands the model asks to run are denied.

## Results

| App | Connection | website | application | Time | Root cause | Fixed or open |
|---|---|---|---|---|---|---|
| opencode 1.19.5, attempt 1 (LIVE) | CLI-ACP, deepseek-v4.1-flash-free, 540 s (the `serve` way spent 300 s on a prompt OpenCode never started, then ACP) | FAIL `no-files`, 250 s | not run | 250 s (build) | Both free models called OpenCode's own `write` tool although told to reply with commands; THE-VEL refused each one and then judged the reply "no tool call". The whole file content was in the refused requests (B-4). Live activity: first line after 3 s, longest silence 241 s (the one-model-answer wait; this run was built before B-1). | B-4, B-5 fixed |
| opencode, attempt 2 after fixes (LIVE) | CLI-ACP, deepseek-v4.1-flash-free; 177 s to connect (serve way: "Free usage exceeded" on 3 Zen models, 1 never started, given up at 49 s by B-5; ACP proof 35 s) | **PASS** (4 files, independent check passed) | see below | 39 s build, 221 s total | Passed through B-4: Beam Free used its own `write` four times; THE-VEL took each over as its own Write. Live activity: first line 3 s, longest silence 24 s. `npm test` verification denied by the test. | fixed (LIVE) |

## Harness bugs found

| # | Bug | Fix | Test |
|---|---|---|---|
| B-1 | A long reply over ACP or OpenCode's server showed nothing while it arrived (message chunks and polls produced no event), so the user saw silence and the 150 s stall guard could stop a working agent. | `acp-brain.ts`, `opencode-server.ts`: "working, N characters of output so far" every 10 s, only when more arrived (a hung call stays silent). | `tests/cli-progress.test.ts` (LOCAL-FIXTURE/MOCK) |
| B-2 | While connecting, tried ways were recorded only at the end: minutes with no sign of progress. | `connect.ts` records each failed way as it happens (state `testing`). | seen LIVE in the opencode run |
| B-3 | With the provider unreachable (`getaddrinfo ENOTFOUND opencode.ai`, real network drop) all 7 tries ran (11 min) and the result was "no way found". | `connect.ts`: stops after two tries that cannot resolve or reach the host; state `busy`, "could not be reached". | `tests/connect.test.ts` (MOCK) |

| B-4 | ACP: models that use their own write tool (both OpenCode free models, LIVE) were refused and the step then failed as "no tool call", although the refused request held the whole change. | `acp.ts` reports refused requests; `acp-brain.ts` `proposedCommands`: a refused file edit (diff content or path/content input) inside the workspace, with a tool THE-VEL offered in that step, becomes THE-VEL's Write/Edit (its permissions and checkpoints). Plan mode, outside paths, secret files, unclear edits and commands stay refused. CLI agents only. | `tests/acp-brain.test.ts` (LOCAL-FIXTURE) |
| B-5 | OpenCode's server accepted a prompt (an OpenRouter free model) and never started it: no assistant message, session not busy. THE-VEL waited the full 300 s. | `opencode-server.ts`: given up after 45 s idle with no answer begun; `connect.ts` then tries the next free model. | `tests/cli-progress.test.ts` (MOCK server) |

## Open findings in files this task does not own

- `packages/harness/src/sessions/sqlite-store.ts` `saveCheckpoint` inserts `ON CONFLICT(session_id, ckpt_id) DO NOTHING`, while `checkpoints.ts` saves the growing manifest after every file of a turn. Only the first file of a turn is persisted (seen LIVE: 4 files written, the manifest in the run's database holds `index.html` only, and the task report says "Files changed (1)"). Rewind of that turn would miss the others. OPEN (needs `DO UPDATE SET manifest_json`).

## Run log

- 15:33 opencode website: attempt cut off with the agent session while connecting; no result, no build prompt sent.
- 16:20 opencode website: NOT CONNECTED, network down (`ENOTFOUND opencode.ai` on all 7 tries, 672 s). No prompt reached the provider; led to B-3.
- 16:51 opencode website (build attempt 1): connected over ACP after 628 s total, build prompt sent, `no-files` (see table).
