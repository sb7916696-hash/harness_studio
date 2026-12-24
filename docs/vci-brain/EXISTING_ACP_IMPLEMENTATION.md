# Existing ACP implementation (VCI BRAIN, Phase 0)

Audited 2026-11-12 at commit `9d8425b`. **Nothing here was changed, and no replacement is
proposed**: no verified defect requires one (§6).

## 1. "Three phases": not found

The prompt refers to three implemented ACP phases. No source file or document in this repository
names three phases of ACP work: `docs/` mentions ACP in `CONTEXT_HANDOFF.md`, `PROJECT_STATUS.md` and
`VERIFICATION_REPORT.md`, and none of them describes a three-phase lifecycle (the "Phases 8 and 9"
in the verification report are about router work, not ACP).

What does exist is three layers. This grouping is the audit's own reading, **not** the user's
three phases; if the prompt means something else, that needs to be identified (open question 1 in
the integration plan).

| Layer | Responsibility | Files |
|---|---|---|
| A. Discovery of how to start an agent in ACP mode | Find installed agents and the exact command that starts each in ACP mode, from the official registry and the agent's own `--help`; never download anything | `router/acp-registry.ts`, `acp-registry.json`, `agents.ts` (`defFromHelp`, `acpCommand`, `localAcpAgents`) |
| B. The protocol client | Speak ACP over stdio as the client | `acp.ts` (`AcpClient`) |
| C. Live-session management as a brain | One live session per chat and agent, ready spares, health check, refusal policy, streaming | `router/acp-brain.ts` |

A fourth path, the "whole task" run, uses layer B but lets the agent edit files:
`acp.ts` `runAcpAgent` ← `router/transports.ts` `runAcp` ← `Router.route`.

## 2. Layer A: discovery

- `acp-registry.json` is a snapshot of the official registry (45 agents on 2026-11-09), refreshed
  at most daily into `~/.harness/acp-registry.json`. `simplify()` reduces it for this platform.
- `localAcpAgents()` returns only agents that are **already installed** (binary on PATH, or an npm
  package found through `npm root -g` and its `bin` field). `ADAPTER_FOR` maps installed adapters
  to their agents.
- `defFromHelp` recognises the ACP forms in an agent's `--help`: `--experimental-acp`, `--acp`, an
  `acp` subcommand, `--mode acp`, `exec --output-format acp-daemon`, `agent stdio`.
- `acpCommand(agentId)` resolves the command (unwrapping npm `.cmd` shims).
- Tests: `acp-registry.test.ts` (4 tests).

## 3. Layer B: the protocol client (`acp.ts`, 354 lines)

Newline-delimited JSON-RPC 2.0 over the agent's stdin and stdout.

| Direction | Methods |
|---|---|
| client → agent | `initialize` (`protocolVersion: 1`, `fs` capabilities, `terminal: false`), `session/new` (3 min timeout), `session/prompt` (45 min), `session/set_model`, `session/set_mode`, `session/cancel` |
| agent → client | `session/update` (messages, thoughts, tool calls), `session/request_permission`, `fs/read_text_file`, `fs/write_text_file` |

`fs.writeTextFile` is declared only when access is not `"read"`. `close()` kills the whole process
tree. `takeOutput()` and `alive` serve layer C. Models are read from `session/new`'s `models`
field or a `model` config option.

## 4. Layer C: live sessions (`router/acp-brain.ts`, 262 lines)

- `openBrain`: a client with access `"read"`; permission requests are allowed only for kinds
  `read`, `search`, `think`, `fetch`, every other request is refused and shown; then `setMode("plan")`.
- One session per `RouteState.key|agentId` (`brains`), closed after 3 h unused, at most 8 live.
- `keepAgentsReady`: a started spare per proved agent, checked every 60 s (called from `start.ts`).
- Per step: the first step sends the whole prompt; later steps send only Harness-Studio's new tool
  results (4 k characters each). Replies go through `parseStructured ?? parseReply`.
- Tests: `acp-brain.test.ts` (1 test: the agent's own command is refused, comes back as a Harness-Studio
  command, and the session is kept), using `fixtures/fake-acp-agent.mjs`.

## 5. Who calls what (verified by reference search)

| Symbol | Used by |
|---|---|
| `AcpClient` | `acp-brain.ts`, `acp.ts` (`runAcpAgent`, `prewarmAcp`, `listAcpModels`) |
| `acpBrainStream` | `models.ts` (live route), `connect.ts` (`tryWay` proof) |
| `keepAgentsReady`, `closeWarmAcp` | `start.ts` |
| `runAcpAgent` | `transports.ts` `runAcp` ← `router.ts` (whole-task path) |
| `prewarmAcp` | only `runAcpAgent` (startup pre-warming was removed from `prepareAgents` in commit `9f6f754`, because it left sessions running for signed-out agents) |
| `acpCommand` | `acp-brain.ts`, `transports.ts` |
| `listAcpModels` | **nothing** (dead) |
| `liveSessions` (acp-brain) | **nothing** (never wired to the UI) |

## 6. Gaps found (none requires replacing ACP code)

| # | Gap | Evidence | Needed before any change |
|---|---|---|---|
| 1 | `initialize` sends `protocolVersion: 1`, but the agent's returned version is never read or stored, so a version mismatch would not be noticed | `acp.ts:124`, no other `protocolVersion` use | a failing agent or protocol version to justify a change |
| 2 | `runAcpAgent` (whole-task, own tools) has no test | no test file references it | a test, not a rewrite |
| 3 | `session/cancel` exists (`acp.ts:162`) but no test covers it | no `cancel` or `abort` in the ACP tests | a test |
| 4 | `AcpClient` is tested only through one brain test | `acp-brain.test.ts` has 1 test | more protocol tests |
| 5 | `listAcpModels`, `liveSessions` are unused | §5 | removal needs approval (see the duplicate report) |

Agent-side ACP failures seen on this PC are not client defects: Hermes timed out at
`initialize`; Gemini reported a missing key; agy and iFlow reported "Authentication required";
Qwen timed out at `initialize` on both runs. Mistral Vibe timed out on one start and connected on the next.

## 7. Preserved

All three layers and the whole-task path are preserved as they are. VCI BRAIN will use them
through their existing interfaces (`Connections`, `acpBrainStream`); it will not add an ACP client,
server, session manager or adapter directory.
