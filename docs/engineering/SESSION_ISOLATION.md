# Per-task session and file isolation

Rule: when the router uses an AI application the user has installed, it must work in a **new**
session and use **only files the harness made**. It never resumes, edits or reads back the user's
own sessions, history or settings.

Code: `packages/server/src/router/run-sandbox.ts`. Tests: `tests/run-sandbox.test.ts`,
`tests/run-sandbox-wiring.test.ts`.

## How it works

`createRunSandbox({ taskId, agentId, root? })` makes one directory per call, a direct child of the
root (`HARNESS_SANDBOX_DIR`, else `~/.harness/data/run-sandboxes`; under vitest the OS temp dir).
The name is `<agent>-<task>-<10 random hex>`, created with a non-recursive `mkdir`, so two tasks
(even with the same task id) never share one. It holds:

- `.thevel-sandbox` (marker: id, task, agent, time, pid) and `record.json` (session id, folder, model)
- `scratch/` (TEMP, TMP and TMPDIR for the agent point here)
- the agent's own config / history files where it has a documented variable for them
  (OpenCode `OPENCODE_CONFIG` -> `opencode.json` with `share: disabled`, `autoupdate: false`;
  Aider `AIDER_CHAT_HISTORY_FILE`, `AIDER_INPUT_HISTORY_FILE`, `AIDER_LLM_HISTORY_FILE`)
- reply-schema files (`reply-schema-<n>.json`, unique per sandbox)

API: `env()` (overrides to merge into the agent's environment), `path(name)` / `write(name, text)`
(refuse anything that leaves the sandbox), `schemaFile(obj)`, `record(patch)`, `sessionPolicy()`,
`dispose()`. `dispose()` removes only that directory, only if it is a marked direct child of the
root (`removeSandboxDir` throws otherwise), and is idempotent. `sweepStaleSandboxes` removes
sandboxes older than 24 h that a crash left behind (runs once per root).

### Session policy (data, `DEFAULT_POLICY` + `AGENT_POLICY` tables in run-sandbox.ts)

`sessionPolicy(agentId)` = default + per-agent additions. Default forbidden flags: `--continue`,
`--resume`, `--session`, `--session-id`, `--last`, `--fork-session`, `--restore-chat-history`,
`--load-session`, `--conversation-id`, `--thread`. Per agent: short forms only where they mean
resume (claude-code `-c -r`, qwen `-c -r`, gemini `-r`, goose `-r -n`, droid `-s`, opencode `-c -s`),
subcommands (`codex exec resume`, `amp threads ...`). `codex -c k=v` is a config override and stays
allowed. `ephemeralFlags` (claude-code `--no-session-persistence`, codex `--ephemeral`) are added
only when the agent's own `--help` lists them (connect.ts `waysFromHelp`).
`forbiddenIn` / `assertFreshSession` are checked in cli-text.ts, pty-agent.ts, mcp-agent.ts and
`runCliAgent`.

## Per-agent table

| Transport | New session by | Harness-owned files | Notes |
| --- | --- | --- | --- |
| OpenCode server (LOCAL-HTTP) | `POST /session` per call, aborted and deleted after | server sandbox (config, TEMP) for the process; per-call sandbox holds the record | MCP servers of the user's configs switched off by `OPENCODE_CONFIG_CONTENT` (read only) |
| ACP (any) | `session/new` only; never `session/load`/`resume`/`list` | one sandbox per live brain, disposed when it closes | a harness session keeps ITS OWN session across steps |
| Headless CLI (claude-code, codex, gemini, qwen, agy, ...) | one-shot invocation; forbidden flags rejected | per-call sandbox: schema file, env | env applies once transports.ts passes `request.env` (patch below) |
| MCP server agents | agent's own server process, no session flags | per-server sandbox | |
| PTY (Freebuff) | fresh terminal, `--continue` rejected | per-call sandbox env | the agent keeps its own tools here (existing rule: only with direct file access) |
| Aider | one-shot | history files redirected into the sandbox | |

## Audit findings (file:line, as audited)

(a) Resume / continue
- `agents.ts:200` Freebuff's help lists `--continue`; no code passes it. Now rejected by policy.
- `acp.ts:132` ACP uses `session/new` only (no load/resume): safe; locked in by test.
- `opencode-server.ts:150` new session per call (already): safe. Title now carries the sandbox id.
- `cli-catalog.json:2150` a README line mentions `ai --session <id>`; it is documentation, not a template. No `oneshot`/`acp`/`mcpServer` template contains a resume flag (test iterates the catalog).
- No built-in `CLI_AGENTS` args contain a resume flag (test iterates them and every `waysFromHelp` way).

(b) Writes to the user's config or state
- `agents.ts:742-758` `connectMcpApp` writes Harness-Studio into Cursor/Claude Desktop/etc. MCP files (with a `.before-the-vel.bak`). Called only from `routes/router.ts:249` and `start.ts:244` (the user-approved "MCP worker" feature), never from a routing call. Unchanged.
- `agents.ts:611-625` `leanConfig` only READS the user's OpenCode configs and answers through an env var; nothing written.
- `agents.ts:146` (aider) writes `.aider.chat.history.md` etc. into the project folder: now redirected into the sandbox by env.
- Agents themselves keep their own history (claude-code, codex, gemini write session files). Not preventable without hiding login; see limits.

(c) Fixed or colliding temp names
- `cli-text.ts:138` fixed `os.tmpdir()/thevel-reply-schema.json`, shared by concurrent calls: replaced by a per-call sandbox file.
- `connect.ts:190` probe folder via `mkdtemp` under the OS temp dir (unique but outside the harness dir): now a sandbox.
- `agents.ts:648` `runCliAgent` task file named by `Date.now()` alone (same-millisecond collision): random suffix added.
- `transports.ts:69` task file in `<project>/.harness/tasks/` already has a random suffix; removed after the call.

(d) Project directory with write access
- `transports.ts:67-70` the task file is written inside the project (the agent must read it from its folder). Harness-owned, removed after.
- Headless routing calls use `access: "read"` (plan / read-only modes); `edit`/`full` only for the user-approved delegated run (`runCliAgent`) and "harness-owned writes" is unchanged.
- PTY agents keep their own tools (no switch exists); existing rule stands.

## Limits (cannot be isolated)

- Login state. `HOME`, `XDG_*`, `CODEX_HOME`, `APPDATA` are NOT redirected: the agent would lose the user's sign-in. So an agent may still record the call in its own history store (claude-code, codex, gemini write sessions; OpenCode ACP stores sessions in its own database). New session, yes; invisible, only where the agent has an ephemeral flag (claude-code, codex) or we delete it (OpenCode server).
- OpenCode's one shared server process takes its environment at start, so the config file is per server, not per call; per-call isolation there is the new session plus its deletion. A crash can leave a session titled `Harness-Studio call <sandbox id>`; `record.json` has its id until the stale sweep.
- A process killed hard cannot dispose; the 24 h sweep cleans its directory.
- Agents' own telemetry/cache directories (outside any variable we know) are untouched and unmanaged.

## Patch for the transports owner (not applied: transports.ts is not in this task's file list)

In `packages/server/src/router/transports.ts`:
1. `RunRequest`: add `env?: Record<string, string>;`
2. In `runHeadless` destructuring add `env: extraEnv`, and in both `spawn` calls use
   `env: { ...agentEnv(agentId, cwd), ...(extraEnv ?? {}) }`.
3. Same in `runAcp`: `env: { ...agentEnv(agentId, cwd), ...(extraEnv ?? {}) }`.
4. Optionally, first line of `runHeadless`: `assertFreshSession(agentId, args)` after `args` is built.

`cli-text.ts` already sends `env: sandbox.env()` and a sandbox `schema.file`, so nothing else changes.
