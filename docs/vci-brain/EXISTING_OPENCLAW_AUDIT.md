# Existing OpenClaw audit

Source: the checkout in `C:\REA-ClaudeCode\openclaw-main\openclaw-main` (read-only for this audit; nothing in it was changed). What was
read: `AGENTS.md`, `README.md`, `src/plugin-sdk/AGENTS.md`, `docs/plugins/sdk-overview/capabilities.md`, `docs/concepts/decision-models.md`,
`docs/concepts/model-failover.md`, `docs/tools/acp-agents.md`, `docs/plugins/onnx.md`, the manifests and READMEs of `extensions/acpx`,
`extensions/clawrouter`, `extensions/duckduckgo`, and the directory layout of `extensions/browser`, `extensions/onnx`, `docs/`.
What was **not** read in depth: the browser plugin's source, the gateway, the 190+ other extensions, the apps. Statements below are
limited to what those files say. Nothing was installed, built or run (the checkout has no `node_modules`).

## 1. What it is

A large TypeScript monorepo (pnpm workspace; Node 24+). One Gateway process owns sessions, channels, tools, permissions and state
(SQLite). About 197 extensions (plugins) provide model providers, channels, tools (browser, web search, ...), and agent runtimes.
`AGENTS.md` sets the engineering rules that bind any change made inside it: small core and capable plugins, one owner per
responsibility, plugins only through documented `openclaw/plugin-sdk/*` contracts and manifest metadata, state in SQLite, redact only
at egress, prove changes end to end.

## 2. There is no existing VCI plugin here

A search for `vci`, `brain` in extension names, docs, manifests and source found no VCI plugin or integration (the only hits were
unrelated fixtures). The "existing VCI plugin" and "three ACP phases" the master prompt mentions are therefore **not in this checkout**.
The ACP implementation that exists is the harness's own (`EXISTING_ACP_IMPLEMENTATION.md`) and OpenClaw's separate `acpx` plugin.

## 3. What OpenClaw already provides (do not rebuild)

| Capability the master prompt asks for | What OpenClaw already has | Where |
|---|---|---|
| Run external coding agents | ACP runtime plugin `acpx`: Claude Code, Codex (ACP), Cursor, Copilot, Droid, OpenCode, Gemini CLI, Grok Build and others; sessions, cancellation, resume | `extensions/acpx`, `docs/tools/acp-agents.md` |
| Exposing OpenClaw to external clients | `openclaw acp` (OpenClaw as ACP server), `openclaw mcp serve` (MCP) | `docs/tools/acp-agents.md` |
| Failover and quota handling | Auth-profile rotation, model fallback chain (`agents.defaults.model.fallbacks`), bounded same-model recovery that continues the transcript, per-route rate-limit gates honouring `Retry-After`, visible "Waiting for rate limit" | `docs/concepts/model-failover.md` |
| A small model that makes typed decisions | **The `decisionModel` role**: a documented provider API (`api.registerDecisionProvider`, contract V2) returning typed choice / score / Boolean answers; the core `decision_evaluate` tool; a Control UI "Decision" picker | `docs/concepts/decision-models.md`, `docs/plugins/sdk-overview/capabilities.md` |
| A local classifier running on CPU | The `onnx` plugin: persistent subprocess worker, explicit model download, hashes verified | `extensions/onnx`, `docs/plugins/onnx.md` |
| Web search | `duckduckgo` plugin (a web-search provider with region and SafeSearch settings) and several others | `extensions/duckduckgo` |
| Browser control | `browser` plugin (profiles, control auth, Chrome extension relay, node host) and tool docs | `extensions/browser`, `docs/tools/browser*.md` |
| Scheduling | Cron jobs, hooks, standing orders | `docs/automation/` |
| Pool and quota visibility | ClawRouter plugin: pool dashboard, usage provider, quota windows (for that router's own service) | `extensions/clawrouter` |

## 4. The integration surface for VCI BRAIN

The documented fit is a **decision provider plugin** (contract V2), built the way `onnx` is built:

- the plugin declares `contracts.decisionProviders` and a model catalog with `chat: false` entries (typed-only model);
- inference runs in a persistent local subprocess (a Python process hosting the VCI model, spoken to over stdio JSON lines) so Gateway
  startup stays cheap;
- the plugin calls `isAdmissible()` once when a request starts and again after any queue wait or before a retry;
- answers are validated by the host before use; usage and cost are recorded by the host.

Fit and limits, honestly:
- The decision API returns *typed answers to rubric questions* (choice, score, Boolean, list, optional native question types), not
  arbitrary JSON objects. VCI's `route` reply (intent, level, unclear, named application) can be expressed as a small set of choice
  questions; the deterministic policy (`vci_brain/integration/resolve.py`, already built) then derives the decision. Whether the host's
  question types cover every field VCI needs is **unverified** until the plugin is built against the real SDK.
- Nothing from the V2 decision contract was compiled or run here. The ONNX plugin docs say the V2 API needs a matching source checkout
  and that released `2026.10.4` exposes V1 only.
- Any change inside `openclaw-main` must follow its `AGENTS.md` (SDK subpaths, manifest metadata, tests, `pnpm` gates). That needs a
  dependency install of the whole workspace, which was not done.

## 5. Findings that affect the plan

1. Much of the master prompt's "build" list (ACP execution, fallback across models and profiles, DuckDuckGo search, browser control,
   scheduling, quota windows, decision API) already exists as OpenClaw features. The remaining gap is the VCI decision provider and
   the harness-side policy, not new managers. Building parallel ones would contradict both the master prompt ("do not create duplicate
   infrastructure") and OpenClaw's own rules.
2. OpenClaw's fallback is model- and auth-profile-based inside one gateway. The harness's router has its own availability and
   connection ladder. Which of the two owns fallback for a given task needs one decision (owner per responsibility); the plan is
   that the harness remains the final authority and treats OpenClaw as one connection method.
3. OpenClaw's rules forbid speculative complexity and require end-to-end proof; the integration should start as a single plugin with one
   routed question type and be extended only with evidence.
