# UNIVERSAL-HARNESS and OpenClaw: how they connect

Source: OpenClaw docs read on 2026-11-16 (`docs/gateway/openai-http-api.md`, `docs/gateway/tools-invoke-http-api.md`, `docs/cli/acp.md`,
`docs/concepts/decision-models.md`, `docs/plugins/sdk-overview/capabilities.md`). Nothing here has been run yet unless marked "verified".

## Status and corrections (2026-11-16, verified live)

- **OpenClaw is the primary brain for routing only.** The harness does not use OpenClaw to generate answers: the secondary brain is the
  CLI and desktop AI agents and chatbots the harness already routes to. So there is **no chat model, no `harness` agent and no
  `/v1/chat/completions`** in the OpenClaw configuration (sections 2 and 3 below describe an option that was dropped).
- **Verified on a running Gateway** (isolated state dir, OpenClaw 2026.11.3 built from source, `vci-router` loaded from its source folder with
  `plugins.load.paths`, worker backend `vci` = the trained checkpoint): the harness's own client (`openclaw/client.ts`, `decision-wire.ts`,
  `brain.ts`) called `POST /tools/invoke` with `agentId: "brain"` and got typed answers back in 288 to 444 ms, which the deterministic policy
  turned into decisions (`scripts/live_brain_check.ts`).
- **Wire facts the live run corrected:** the decision provider takes a plain-text state; the question ids are `intent`, `level`, `time`,
  `unclear` (labels end in `clear`), `application` and `error_class`; an unavailable provider answers HTTP 200 with `details.status`
  `"unavailable"`; the plugin caps `requestTimeoutMs` at 30000; the first request after a start waits for the worker to load (10 to 17 s for
  the trained model, about 190 s for the Qwen placeholder), so the first call can fall back to the rule-based router.
- **Still unverified:** a Gateway restart under load; the placeholder backend inside the 30 s cap; the three `deny: ["*"]`-style
  assumptions in `GATEWAY_CONFIG_FINDINGS.md` no longer matter without the `harness` agent.

## The rule that shapes everything

**The harness owns the tools and the final result. OpenClaw only decides and generates.** The model recommends; deterministic code decides;
the harness executes, writes files, verifies, and reports.

## Why not the ACP bridge

`openclaw acp` makes OpenClaw an ACP server, but its own compatibility table says client filesystem methods (`fs/read_text_file`,
`fs/write_text_file`) and client terminal methods (`terminal/*`) are **unsupported**: OpenClaw would run its own tools inside the Gateway, and the
harness could not own tool calling. (This is also why the harness router already refuses ACP while "Require harness-owned writes" is on.)

## The three Gateway HTTP surfaces the harness uses (loopback only, shared-secret token)

```
 harness router ──(1) POST /tools/invoke  {tool:"decision_evaluate", ...}──▶ OpenClaw Gateway ──▶ vci-router plugin ──▶ worker ──▶ model
                  ◀──────── typed answers: intent, level, time, unclear, named / error class ──────────────────────────────────

 harness agent loop ──(2) POST /v1/chat/completions {model:"openclaw/<agent>", tools:[harness tools], messages, x-openclaw-model:<provider/model>}──▶ Gateway
                  ◀── choices[0].message.tool_calls  (the CLIENT executes them) ◀── agent generates only
                  ──▶ the harness runs the tool through ITS permission engine and workspace, then posts {role:"tool", tool_call_id, content}
                  ... until finish_reason "stop": the harness has the answer, files changed by ITS tools, ITS verification

 harness discovery ──(3) GET /v1/models, plus the Gateway protocol/CLI for model and quota inventory──▶ Gateway
```

1. **Routing brain: `POST /tools/invoke`** with the core tool `decision_evaluate`, served by our `vci-router` decision-provider plugin. The
   answer is validated and turned into a decision by the deterministic policy (`vci_brain/integration/resolve.py` and the router). If the call
   fails or times out, the harness falls back to its own rule-based router. Always enabled; subject to the tool policy (a tool not allowed is a 404).
2. **Generation with the harness's own tools: `POST /v1/chat/completions`** (disabled by default; `gateway.http.endpoints.chatCompletions.enabled`).
   The caller passes `tools` (OpenAI function tools); the agent answers with `tool_calls`; **the caller executes them** and sends `role:"tool"`
   results back with the matching `tool_call_id`; this repeats until the final answer. The `model` field names an OpenClaw *agent target*
   (`openclaw/default`, `openclaw/<agentId>`); the header `x-openclaw-model: <provider/model>` picks the backend model for that call, which is how
   the harness's router switches models and providers; `agents.defaults.model.fallbacks` and auth-profile rotation give OpenClaw's own
   failover on quota or rate limits. For the harness this is an OpenAI-compatible provider (the harness already has an `openai-compat`
   provider kind), so its existing tool loop, permission modes and workspace apply unchanged.
3. **Discovery: `GET /v1/models`** (agent targets) and OpenClaw's model and quota views; merged into the harness's device inventory
   (`GET /api/inventory`) so the router sees what OpenClaw can reach.

## OpenClaw configuration that makes it true (to be written and tested)

- Gateway on loopback, shared-secret token auth; the token lives in OpenClaw's secret store or an environment variable, never in a repo file.
- `gateway.http.endpoints.chatCompletions.enabled: true`.
- A dedicated agent for the harness (`harness`) whose **tool policy denies OpenClaw's own tools** (exec, file writes, browser, messaging) so
  that the only tools it can call are the harness's client function tools. Without this, "the agent can use sensitive tools" per the docs, and
  the harness would not own tool calling. (`tools.profile`, `agents.<id>.tools.allow/deny`; to be verified on a running Gateway.)
- Decision model: the `vci-router` provider selected as the `decisionModel` (typed-only, `chat:false`), with `decision_evaluate` allowed for the HTTP
  invoke surface.
- Model failover for the harness agent: `agents.defaults.model.fallbacks`.
- The model behind the worker is a config value (`backend`, `model`): a placeholder now, the trained model later.

## What stays in the harness

Routing for external CLI and desktop applications (the connection ladder, text-command mode, quota windows, session isolation, device inventory),
workspace snapshots, permission engine, build and test verification, and the final report. OpenClaw is one more way to reach models and to host
the routing model; it does not replace these.

## Known limits and open points

- `/tools/invoke` and `/v1/*` with a shared-secret token are full operator access: keep them on loopback; the harness stores the token like any key.
- Whether `decision_evaluate` can be invoked over `/tools/invoke` under the default tool policy, and how its typed questions are expressed, is
  verified only when the Gateway runs with the plugin.
- External CLI apps driven by OpenClaw's own ACP runtime run their own tools; for those the harness uses its own router transports instead.
- OpenClaw's agent loop adds latency per call compared with calling a provider directly.
