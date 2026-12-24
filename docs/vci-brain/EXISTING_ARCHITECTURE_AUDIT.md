# Existing architecture audit (VCI BRAIN, Phase 0)

Harness-Studio is this repository. Its code, configuration and older documents still say
"Harness-Studio"; the rename is planned in `VCI_BRAIN_INTEGRATION_PLAN.md` §6 and has not been done.

Audited on 2026-11-12, branch `vci-brain-audit`, cut from `router-cli-connection-hardening` at commit
`9d8425b` (clean working tree, nothing of the user's was uncommitted). Everything here comes from
reading the code, running scripts over it, or running the test suites. Earlier engineering reports
(`docs/engineering/PART1_HARNESS.md`, `PART2_UNIVERSAL_ROUTER.md`) describe the same system in more
depth; they are references, and where this audit disagrees with them, this audit is newer.

## 1. The most important finding: parts of the prompt do not exist here

| The prompt assumes | What this checkout contains |
|---|---|
| An **OpenClaw integration** | No integration code. `cli-catalog.json` has one catalog entry for OpenClaw (a third-party agent, binary `openclaw`, taken from its README), so the router could connect it **if installed**; that has not been tried. |
| **VCI components** | None. The strings `VCI`, `Universal Control Intelligence` and `openclaw` appear nowhere in the source, on this branch or on `main`. |
| An **application discovery report** with a capability schema | No object with that name. The closest data (§4) is `FoundCliAgent`, `Connection`, the model pool and the `/api/router/cli` view. |
| **Three implemented ACP phases** | No document or code names three phases. See `EXISTING_ACP_IMPLEMENTATION.md` §1 for what exists and how it can be read. |
| An existing **task dispatcher** | None. Closest: `AgentLoop` (one step per model call), `ModelRouter.run`, the `Task` tool (subagents), `Scheduler`, and `BridgeHub` tasks. |
| Policy "**GUI automation prohibited**" | The router uses no GUI automation: nothing in `packages/server/src/router/` touches a screen. A `Computer` tool exists in the harness (`packages/harness/src/tools/computer.ts`) as an agent tool the user must switch on; it is not a way to connect to an application. |

A sibling folder `C:\REA-ClaudeCode\rea` is an unrelated third-party project ("REA: Reverse
Engineer Anything", an MCP server). It has no VCI or OpenClaw integration either, and it was not
modified. If the prompt describes a different repository or branch, VCI BRAIN cannot be integrated
as described until that is identified (question in the plan, §1).

## 2. Repository

| Package | Source lines (.ts/.tsx) | Role |
|---|---|---|
| `shared` | 1,047 | zod schemas: canonical messages, DTOs |
| `providers` | 2,852 | model adapters, reset-time parsing |
| `harness` | 16,803 | agent loop, tools, permissions, hooks, checkpoints, compaction, handoff, MCP client, CLI |
| `server` | 14,134 | Fastify API, sessions, SSE hub, vault, the Universal Router |
| `web` | 10,734 | React UI |

292 source files, 1,164 exported symbols. No package loads model weights in-process: no ONNX,
GGUF, llama, torch or transformers dependency in any `package.json`. Local models are reached only
through servers (Ollama, LM Studio, llama.cpp) as OpenAI-compatible providers.

## 3. Baseline (measured 2026-11-12, this branch)

| Check | Result |
|---|---|
| build, typecheck (server), lint | pass |
| providers / harness / server tests | 121 / 288 / 313 pass |
| security suite | 66 pass |
| `shared`, `web` | no unit tests (`web` has Playwright E2E, not run here) |

## 4. Execution flow (traced in the code)

```
UI  POST /api/sessions/:id/messages            routes/sessions.ts
 └ SessionRuntime.runTurn → AgentLoop.run       session/manager.ts, harness loop/agent-loop.ts
    └ provider.stream(request)                  provider "router" → RouterAdapter (router/index.ts)
       └ ModelRouter.run                        router/models.ts
          ├ isConversation? → fast path (no scan, no tools)
          ├ ratePrompt → taskBrief → rank(level)       rate.ts, brief.ts
          └ per candidate: open()
              direct      → provider adapter (API key / local server)
              cli-text    → by the agent's proved way:
                 LOCAL-HTTP  opencode-server.ts      CLI-ACP  acp-brain.ts → acp.ts AcpClient
                 MCP-SERVER  mcp-agent.ts            PTY      pty-agent.ts
                 CLI-HEADLESS cli-text.ts → transports.runHeadless
              agent       → Router.route (whole task, agent's own tools, snapshot + diff)
    events → harness executes the tool calls (permissions, checkpoints) → SseHub → UI
Startup: start.ts → prepareAgents (startScan, modelPool.refresh) → Connections.connectAll
         → keepAgentsReady (live ACP sessions for proved agents)
```

The data VCI BRAIN would need already exists at runtime:

| Need | Existing source |
|---|---|
| Installed applications and their ways in | `findCliAgents()` → `FoundCliAgent` (`agents.ts`) |
| Proved connection method, state, real errors | `Connections.view()` → `Connection` (`router/connect.ts`), `GET /api/router/cli` |
| Models per agent, access, tier | `ModelPool.view()` (`model-pool.ts`), `GET /api/router/pool` |
| Rests (quota, auth, busy) with reasons and reset basis | `Router.resting()`, `Unavailable` (`router/availability.ts`) |
| Why each model was left out of a ranking | `ModelRouter.describeRejections()` |
| Spend limits and tokens used today | `RouterSettings.limits`, `SessionStore.sumTokensSince` |
| Every model call with timing and tokens | `invocations` table, `GET /api/invocations` |
| Task state to hand over | `buildHandoff` (`harness/src/context/handoff.ts`), `GET /api/handoffs` |

## 5. Key modules: callers, callees, use and tests

| Module | Called by | Calls | Active? | Duplicates | Tests |
|---|---|---|---|---|---|
| `router/models.ts` `ModelRouter` | `RouterAdapter`, `providers.ts` (source) | `Router`, `Connections`, transports, `availability` | yes | ranking overlaps `Router.rank` | `router-session`, `quota-routing` |
| `router/router.ts` `Router` | `ModelRouter`, `routes/router.ts` | `ModelPool`, runners | yes (rests, picks, decisions, whole-task) | `rank`/`FIT` overlap | `router.test` |
| `router/connect.ts` `Connections` | `start.ts`, `models.ts`, `context.ts` | `tryWay`, transports | yes | proof overlaps `testCliAgent` | `connect.test`, `more-ways.test` |
| `model-pool.ts` | `context.ts`, `routes/router.ts` | agent list commands, `runProbe` | yes | probes overlap connection proofs (merged in part, Phase 1) | `model-pool.test` |
| `router/availability.ts` | `models.ts`, `connect.ts`, `router.ts` | none | yes | overlaps `harness/routing/faults.ts` | `safety`, `quota-routing` |
| `acp.ts` `AcpClient` | `acp-brain.ts`, `runAcpAgent` | agent subprocess | yes | none | via `acp-brain.test` only |
| `router/acp-brain.ts` | `models.ts`, `connect.ts`, `start.ts` | `AcpClient`, `acpCommand` | yes | none | `acp-brain.test` |
| `router/acp-registry.ts` | `agents.ts` | registry JSON, `npm root -g` | yes | none | `acp-registry.test` |
| `agents.ts` discovery | `model-pool`, `transports`, `desktop-scan`, `connect` | `which`, help cache | yes | `findCliAgents` is called from 4 places in 3 files; `model-pool` and `transports` each keep their own 60 s cache | partly |
| `desktop-scan.ts` | `routes/router.ts` (scan, test) | `findCliAgents`, `testCliAgent` | yes (UI Scan/Test) | `testCliAgent` overlaps `Connections` | 1 file |
| `bridge.ts` `BridgeHub` | `routes/router.ts`, `context.ts` | none | yes | none | `mcp-worker.test` |
| `router/snapshot.ts` | `models.ts` (`guarded`) | fs | yes | none | 1 file |
| `harness/loop/invocation-ledger.ts` | `agent-loop.ts` | store | yes | overlaps `usage` table | `router-session` |
| `harness/context/handoff.ts` | `agent-loop.ts`, `models.ts` | store | yes | none | `phase2-context` |
| `session/manager.ts` | routes | harness | yes | none | many |
| `hub/hub.ts`, `translator.ts` | session manager, events route | SQLite, redactor | yes | none | `sse.test` |

## 6. Logging, monitoring, optimisation (existing)

- Logging: `logging.ts` (leveled, file with size cap), global `Redactor`, SSE heartbeats. There is
  **no latency or percentile endpoint**; the invocation ledger holds the raw data to build one.
- Performance already in place: live ACP sessions with ready spares and a 60 s health check,
  one reused `opencode serve`, on-disk `--help` cache and a PATH index, ageing of old tool output
  (a simulated 30-step job sends 35.7% of the input tokens), lazy MCP tool schemas, a no-scan fast
  path for greetings, prompt-cache-friendly placement of per-prompt text.

## 7. Security and permissions (existing)

Permission engine with modes and a path guard, workspace trust by fingerprint, hooks, vault (OS
keyring or AES-256-GCM file), redaction of logs and SSE, SSRF guard on fetches, sanitized child
environments, loopback binding with Host and Origin checks, checkpoints and revert, snapshot and
diff for any agent allowed to edit files. The router's agents are read-only brains by default:
Harness-Studio runs every tool.

## 8. What was changed in this phase

Created branch `vci-brain-audit`; added `scripts/audit-unused-exports.cjs`,
`scripts/vci-compute-estimate.py` and these reports under `docs/vci-brain/`. **No source code was
changed or deleted.**
