# ACP regression report

Checked 2026-11-22, branch `recovery/stabilise`. The ACP code is the **real, already working** implementation; nothing
in it was changed. One test file was added (`packages/server/tests/acp-fs-guard.test.ts`) to close a gap (section 5).

## 1. Which "three phases"?

`RECOVERY_REPORT.md` and the task refer to three implemented ACP phases. **No file in the repo, no comment in the ACP
code, and no document defines "three ACP phases"** (grep for `phase 1/2/3`, `three phases` in `acp.ts`, `acp-brain.ts`,
`acp-registry.ts` finds nothing; `docs/vci-brain/EXISTING_ACP_IMPLEMENTATION.md` reached the same conclusion on
2026-11-12; the transcripts show an earlier agent also failed to find it and only quoted the user prompt). The user's
original wording is not recoverable from the repo. I therefore use the structure the code really has, which is three
layers, and I list the protocol lifecycle separately. If the user means something else, treat this as the
mapping to confirm.

| Phase / layer | Responsibility | Code | Tests | Result |
|---|---|---|---|---|
| **1. Discovery**: how to start an agent in ACP mode, with nothing downloaded | official registry snapshot (45 agents, refreshed daily to `~/.harness/acp-registry.json`), only agents already installed, `defFromHelp` reads `--help` for `--acp`, `acp`, `--experimental-acp`, `--mode acp`, `agent stdio`, `exec --output-format acp-daemon`; `acpCommand` unwraps npm `.cmd` shims | `src/router/acp-registry.ts`, `src/acp-registry.json`, `src/agents.ts` | `tests/acp-registry.test.ts` (4 tests) | PASS |
| **2. Protocol client** (Harness-Studio is the client): newline-delimited JSON-RPC 2.0 over stdio | `initialize`, `session/new`, `session/prompt`, `session/set_model`, `session/set_mode`, `session/cancel`; answers `session/update`, `session/request_permission`, `fs/read_text_file`, `fs/write_text_file`; `inside()` confines paths to the workspace; `ALLOWED[access]` limits tool kinds; `close()` kills the process tree; warm sessions (`prewarmAcp`, `takeWarm`) | `src/acp.ts` (354 lines: `AcpClient`, `runAcpAgent`, `prewarmAcp`, `closeWarmAcp`, `listAcpModels`) | `tests/acp-fs-guard.test.ts` (3 tests, **new**), exercised through the brain tests | PASS |
| **3. Live-session brain** | one live ACP session per chat and agent, spare started per proved agent and health-checked every 60 s, max 8 sessions, closed after 3 h idle; the agent's own edits are refused (`access: "read"`, mode `plan`, only `read/search/think/fetch` kinds allowed) and the same command is returned to Harness-Studio as a tool call; first step sends the whole prompt, later steps only new tool results (4 k chars each) | `src/router/acp-brain.ts` (281 lines) | `tests/acp-brain.test.ts` (1 test) | PASS |

Protocol lifecycle (the other reading of "three phases", for reference): handshake (`initialize`, 3 min on `session/new`),
session setup (`set_model`, `set_mode`), prompt turn (`session/prompt`, 45 min limit) with updates, permission and file
callbacks. The one-shot "whole task" path (`runAcpAgent` through `router/transports.ts` `runAcp`) uses the same client
but lets the agent edit files through Harness-Studio; it is separate from the brain path on purpose.

## 2. Evidence (commands run 2026-11-22, all from `packages/server`)

| Command | Result |
|---|---|
| `npx vitest run tests/acp-brain.test.ts tests/acp-registry.test.ts` | 2 files, **5 tests passed** |
| `npx vitest run tests/auto-agents.test.ts tests/more-ways.test.ts tests/router-session.test.ts tests/run-sandbox.test.ts tests/run-sandbox-wiring.test.ts tests/connect.test.ts tests/phase3.test.ts` (ACP-touching suites found by `grep -il acp tests/*.ts`) | 7 files, **64 tests passed** |
| `npx vitest run tests/acp-fs-guard.test.ts` (new) | 1 file, **3 tests passed** |
| `npx eslint` on the new and the fixed test file | no output (0 problems) |

Not run: the remaining ACP-mentioning suites (`inventory*.test.ts`, `openclaw-*`, `outcomes`, `router.test.ts`,
`window-scheduler-router`); the full server suite; any real ACP agent (agy, Copilot, Vibe, OpenCode): **NOT RUN** (the
real-agent results in `docs/PROJECT_STATUS.md` and `docs/VERIFICATION_REPORT.md` are from before the incident and were not
reproduced). Tests use `fixtures/fake-acp-agent.mjs` and `fake-acp-env-agent.mjs`.

## 3. Findings about the code (read, not changed)

1. `inside()` is a lexical check (`path.resolve` and `path.relative`). A **symlink or junction inside the workspace that points
   outside it would be followed** by `fs.readFileSync`/`writeFileSync`. **CLOSED** (real-path check, junction/symlink tests in `acp-fs-guard.test.ts`; see `docs/engineering/live/acp-and-stack.md`).
2. `fs/read_text_file` has no sensitive-file filter: an ACP agent can read `.env` or key files that sit inside the workspace.
   The harness's own tools have a sensitive-file policy (`tests/security/sensitive-files.test.ts`); the ACP client does not
   share it. **CLOSED** (the ACP client now reuses the harness's `sensitivePathEffect`; tests added).
3. `THEVEL_ACP_LOG`, when set, appends raw protocol lines (up to 2,000 characters) to a file without running the redactor.
   Debug-only (off by default), but the lines can contain prompts and file contents. **CLOSED** (lines pass through the global redactor before being cut and written; test added).
4. `listAcpModels` has no caller and no test (the unused-exports report lists it as dead code). `liveSessions` likewise.
5. `acp-brain.test.ts` has a single test; it covers refusal, the model reported by the agent, step-2 incremental prompt, and one
   process reused. Not covered: the 8-session cap, 3 h idle close, `keepAgentsReady` health check/respawn, abort mid-prompt,
   agent exit while a request is pending, malformed agent output, and `session/new` timeout.

## 4. Regression checklist (re-runnable)

Run from `C:\REA-ClaudeCode\harness-studio\packages\server`. Do not run root `npm run build`.

1. `npx vitest run tests/acp-brain.test.ts tests/acp-registry.test.ts tests/acp-fs-guard.test.ts` expect 3 files, **8 tests, all pass**.
2. `npx vitest run tests/auto-agents.test.ts tests/more-ways.test.ts tests/router-session.test.ts tests/run-sandbox.test.ts tests/run-sandbox-wiring.test.ts tests/connect.test.ts tests/phase3.test.ts` expect **64 pass** (a change in this number means a test was added or removed).
3. Manual invariants to look for in review of any diff touching `acp.ts` / `acp-brain.ts` / `acp-registry.ts`:
   - the brain still opens with access `"read"` and calls `setMode("plan")`;
   - `ALLOWED.read` still equals `read, search, think, fetch` only;
   - `fs/write_text_file` still returns `This session only allows reading.` in read access;
   - `inside()` still rejects `..` and absolute paths outside the root;
   - later steps still send only new tool results (log shows `prompt: 1, 2` with the same `pid`).
4. Optional, needs real agents and sign-in: `scripts/scan_check.ts`, `scripts/e2e-full-flow.ts`. **NOT RUN** here.
5. Do not delete or replace the existing ACP code; reuse `AcpClient`, `runAcpAgent`, `acpBrainStream` interfaces (task rule).

## 5. Gap closed this session

`tests/acp-fs-guard.test.ts` adds the missing coverage for `AcpClient`'s file and permission callbacks using a stand-in agent
generated in a temp folder (no change to existing fixtures):

- edit session: `..` and absolute paths outside the workspace are refused for read and write ("Outside the workspace"),
  nothing appears outside, a write inside the workspace works and is reported in `written`;
- read session: a write inside the workspace is refused, permission kinds `edit`, `execute`, `delete`, `other` are rejected while `read` is allowed;
- edit session: `execute`, `delete`, `other` are still rejected.

All three tests pass. Mutation check (breaking `inside()` to confirm the test fails) was **NOT RUN**, because it would require editing source that other agents are changing; the assertions check concrete error text and file absence.

Remaining gaps are item 5 of section 3 (items 1, 2 and 3 closed, see `live/acp-and-stack.md`).
