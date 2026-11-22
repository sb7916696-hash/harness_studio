# OpenClaw Gateway configuration findings for an external harness

Source tree read: `C:\REA-ClaudeCode\openclaw-main\openclaw-main` (read-only; nothing was run, built or installed).
Paths below are relative to that root. Tags: **[V]** verified-from-source (file:line cited), **[G]** guess / not proven from source.

## 0. Short answers

1. Dedicated agent `harness` that denies all built-in tools: `agents.entries.harness.tools.deny: ["*"]`. Client function tools from `/v1/chat/completions` are appended after policy filtering, so they survive. [V]
2. `decision_evaluate` is NOT in the default `/tools/invoke` deny list, so it is invocable under default policy as long as the targeted agent has an effective `decisionModel` and its own tool policy does not deny it. Do not target the `harness` agent for it (its `deny: ["*"]` would hide the tool); target a second agent (`brain` below). [V]
3. `decisionModel` resolution is per-agent override, then `agents.defaults.decisionModel`; empty string disables; no chat-model fallback. For `vci-router/routing-facts` only `choice` questions with the fixed label sets and text state are accepted. [V]
4. Fallbacks are `agents.entries.<id>.model = { primary, fallbacks: [...] }`; `x-openclaw-model` is checked against `agents.defaults.modelPolicy.allow` / `agents.entries.<id>.modelPolicy.allow`. [V]
5. Config is JSON5 at `OPENCLAW_CONFIG_PATH`, state at `OPENCLAW_STATE_DIR`; headless start is `openclaw gateway run --port N --bind loopback --auth token --token T` with `gateway.mode: "local"` in config (or `--allow-unconfigured`). [V]

## 1. Agent `harness` with all built-in tools denied

Config keys (JSON5):

```json5
agents: {
  ownership: "explicit",
  entries: {
    harness: {
      workspace: "...",
      model: { primary: "...", fallbacks: [...] },
      decisionModel: "",            // see below
      tools: { deny: ["*"] },
    },
  },
}
```

Evidence:

- `agents.entries` is the per-agent map, key is the agent id; `AgentsConfig = { ownership?: "explicit"; defaults?; entries? }`. `src/config/types.agents.ts:36-40` [V]. Doc example with `tools: { profile, allow, deny }` per agent: `docs/gateway/config-agents/entries-and-multi-agent.md:62-67` [V].
- Per-agent `tools` schema is `AgentToolsSchema` built from `CommonToolPolicyFields` (profile, allow, alsoAllow, deny, byProvider, toolsBySender), strict object. `src/config/zod-schema.agent-runtime.ts:499-507, 562-593` [V]. Note `allow` and `alsoAllow` cannot both be set in one scope (`:588-592`) [V].
- `"*"` is a real match-all pattern: `compileGlobPattern` returns `{ kind: "all" }` when the normalized pattern is `"*"`. `src/agents/glob-pattern.ts:16-18, 40-48` [V]. In the matcher "deny patterns always win" (`src/agents/tool-policy-match.ts:1-3, 60-65`) [V], and an EMPTY `allow` list means "allow everything not denied" (`tool-policy-match.ts:66-68`) [V]. So use `deny: ["*"]`; do NOT rely on `allow: []` for deny-all.
- Tool groups (`group:runtime`, `group:fs`, `group:ui`, `group:messaging`, `group:openclaw`, `group:plugins`, ...) exist and expand in deny lists. `docs/gateway/config-tools/tool-policy.md:72-86` [V]. Belt-and-braces alternative if you distrust `"*"`: `deny: ["group:runtime","group:fs","group:ui","group:messaging","group:web","group:memory","group:sessions","group:automation","group:nodes","group:agents","group:media","group:openclaw","group:plugins","bundle-mcp"]` [V that groups exist; G that this list is exhaustive for future tools]. `"*"` is the safer choice.
- Client function tools are not subject to the built-in policy filter: in the embedded runner the surface is `allCustomTools = [...customTools(effectiveTools), ...clientToolDefs]`. `src/agents/embedded-agent-runner/run/attempt-client-tools.ts:195-200` [V]. The request tools come from `payload.tools` via `extractClientToolsFromChatRequest` and are passed as `clientTools: toolChoice.tools`. `src/gateway/openai-http.ts:489-491, 545` [V]. Docs confirm `tool_choice: required` "applies to the caller-supplied HTTP `tools` list, not every internal OpenClaw agent tool". `docs/gateway/openai-http-api.md:220` [V].
- A client tool whose name collides with a built-in/reserved tool name throws a conflict error (`findClientToolNameConflicts`, `AGENT_RESERVED_TOOL_NAMES`). `attempt-client-tools.ts:150-159` [V]. With `deny: ["*"]` the built-in set is empty, but reserved names still conflict; avoid client tool names such as `read`, `write`, `exec`, `message`, `browser`, `decision_evaluate` [V for conflict mechanism, G for exact reserved list].
- `decision_evaluate` would otherwise be added to every agent with an effective decisionModel (`src/agents/openclaw-tools.ts:587`, `src/agents/tools/decision-tool.ts:18-26`) [V]. `deny: ["*"]` removes it; additionally set `decisionModel: ""` on `harness`: "An empty agent override disables decisions for that agent" (`docs/concepts/decision-models.md:148-150`; code `src/agents/decision-model-setting.ts:6-11`, note `??` keeps `""` from falling through to defaults only because `"" ?? x` returns `""`, and `value ? ... : undefined` yields undefined) [V].
- Select the agent from the harness via the OpenAI `model` field: `openclaw/harness`, `openclaw:harness` or `agent:harness`. `docs/gateway/openai-http-api.md:80-87` [V]. Or header `x-openclaw-agent-id: harness` (`:94`) [V].
- Multi-agent with `agents.ownership: "explicit"`: with more than one configured agent there is no implicit default; requests must name the agent. `docs/gateway/config-agents/entries-and-multi-agent.md:76, 143` [V]. `agents.defaults.systemAgent.agentId` designates the ambient owner (`docs/cli/AGENTS.md`, agents list section; `entries-and-multi-agent.md:112`) [V].
- Sandboxing is an extra layer but not needed: `agents.entries.harness.sandbox.mode` exists (`entries-and-multi-agent.md:51`) [V]. Leave it out; a sandbox adds its own tool gate.
- Also disable the endpoint-wide surfaces you do not want the harness to touch: `/v1/chat/completions` is "full operator access" with the gateway token (`docs/gateway/openai-http-api.md:39-45`) [V]; so tool denial per agent is the only fence, keep the token private and bind loopback.

## 2. `decision_evaluate` via `POST /tools/invoke`

### 2.1 Is it callable under default policy

- Route: `POST /tools/invoke`, always enabled, same port, 2 MiB default body. `src/gateway/tools-invoke-http.ts:25, 42-49`; `docs/gateway/tools-invoke-http-api.md:9-13` [V].
- Auth: shared secret bearer (`Authorization: Bearer <token>`) gives full operator scopes and owner-sender semantics. `docs/gateway/tools-invoke-http-api.md:39-48`; `tools-invoke-http.ts:54-59, 93` [V].
- Default HTTP hard deny list is `DEFAULT_GATEWAY_HTTP_TOOL_DENY`: exec, spawn, shell, fs_write, fs_delete, fs_move, apply_patch, terminal, portal, sessions_spawn, sessions_send, conversations_list/send/turn, automations(cron), gateway, plugins, nodes, computer, mobile_ui, openclaw. `src/security/dangerous-tools.ts:12-51` [V]. `decision_evaluate` is not in it, and it is not in `GATEWAY_OWNER_ONLY_CORE_TOOLS` (`:66-80`) [V]. Therefore `gateway.tools.allow` / `deny` need NOT contain anything for it. Applying: `resolveDefaultGatewayHttpDeny` only filters that list by `gateway.tools.allow` (`src/gateway/tool-resolution-authority.ts:198-212`) and `gateway.tools.deny` is appended as an extra deny (`src/gateway/tool-resolution.ts:252, 261, 303-306`) [V].
- Recommended `gateway.tools`: `{ deny: ["browser", "message", "web_fetch", "web_search"] }` as extra blocks [V mechanism, G on the exact list you want]; leave `allow` unset. Do NOT put `decision_evaluate` in `deny`.
- Requirements for the tool to exist for the targeted agent: effective `decisionModel` (per-agent or defaults) and tool policy not denying it. `createDecisionTool` returns `null` if `!agentId.trim() || !selected`. `src/agents/tools/decision-tool.ts:23-26` [V]. Doc: "An agent receives it when that agent has an effective `decisionModel`, subject to normal tool policy". `docs/concepts/decision-models.md:175-180` [V].
- The agent is chosen by body fields `agentId` and/or `sessionKey` (default `"main"`); `agentId` must match an explicit `sessionKey`'s agent or you get 400. `src/gateway/tools-invoke-shared.ts:134-153, 546-553`; `docs/gateway/tools-invoke-http-api.md:68-69` [V]. If the tool is not available under policy the response is 404 `Tool not available: decision_evaluate` (`tools-invoke-shared.ts:554-560`) [V].
- Tool availability is filtered through the same policy chain as agents (`tools.profile`, `tools.allow`, `agents.<id>.tools.allow`, ...). `docs/gateway/tools-invoke-http-api.md:77-85` [V]. So the `brain` agent must not deny it; `tools: { allow: ["decision_evaluate"] }` on that agent is fine. [V for mechanism; G that a bare `allow: ["decision_evaluate"]` leaves no other policy interfering, since only a live run proves it.]
- Plugins: `vci-router` must be enabled with `cwd`, `backend`, `model`, else outcome is `unavailable/transport`. Manifest `enabledByDefault: false`, `activation.onStartup: false`; worker starts on first request. `extensions/vci-router/openclaw.plugin.json:8-11`; `README.md:46-72`; `src/decisions.ts:165-173` [V]. Whether `plugins.allow` is also required in your install: [G].

### 2.2 Request body shape

Envelope (`ToolsInvokeInput`): `{ tool|name, action?, args, sessionKey?, agentId?, idempotencyKey?, dryRun? }`. `src/gateway/tools-invoke-shared.ts:102-111`; `name` wins over `tool` (`:268`) [V]. `args` must be a JSON object (non-object becomes `{}`) (`:303-306`) [V].

`args` for `decision_evaluate` (schema `DecisionEvaluateInput`, `additionalProperties: false`, required `state` and `questions`; allowed top-level keys are exactly `state`, `questions`, `contractVersion`). `src/agents/tools/decision-tool-schema.ts:28-81`; `decision-tool-contract.ts:19-30` [V].

- Legacy (no `contractVersion`): `state` is a string (becomes `{type:"text",text}`) or JSON; this is what `vci-router` needs (text state). `src/decisions/compatibility.ts:24-30` [V].
- `contractVersion: 2` with tagged state `{type:"text", text}` also works. `decision-tool-contract.ts:31-38` [V].
- A `choice` question: `{ "type": "choice", "instructions"?: any, "criteria": { "<label>": "<description>", ... } }`, criteria must have >= 2 labels. `decision-tool-schema.ts:12-25, 49-54` [V].
- Host bounds: 256 questions legacy / 400 with contractVersion 2, 1 MiB JSON, 20000 nodes, depth 32. `decision-tool-contract.ts:132-133`; `docs/concepts/decision-models.md:389-392` [V].

### 2.3 Response shape

HTTP 200 `{ "ok": true, "result": <tool result> }`. `tools-invoke-http.ts:144-145` [V]. The tool result is `textResult(JSON.stringify(details), details)`, i.e. `{ content: [{type:"text", text:"<json string>"}], details: <outcome> }`. `src/agents/tools/tool-results.ts:3-8`; `decision-tool-contract.ts:147-163` [V]. `details` is:

- `{ status: "ok", result: { model, answers: { <qid>: { type: "choice", choice: "<label>" } }, metadata?: {backend, workerModel, latencyMs} }, provenance: { providerId, rubricVersion, runtimeGeneration } }`. `src/decisions/host-outcomes.ts:27-33`; `extensions/vci-router/src/decisions.ts:109, 193-197, 134-140` [V]. The `vci-router` answers carry no `probabilities` and no `confidence` (README:43-44; manifest `probabilities: "none"`, `confidence: "none"`) [V].
- `{ status: "unavailable", reason, guidance }` where reason is one of disabled, not-configured, credentials-unavailable, authentication, rate-limited, transport, unsupported-input, invalid-response, retiring, overloaded, circuit-open, deadline. `decision-tool-contract.ts:116-144, 151-162` [V]. Unavailable is HTTP 200 with `status: "unavailable"` inside, NOT an HTTP error [V: `execute` returns the result without throwing, `decision-tool.ts:79, 103-105`].
- Errors: 400 `{ok:false,error:{type:"invalid_request"|"tool_error",message}}` for bad input (e.g. `tools.invoke requires name`, malformed args throws `Invalid decision_evaluate input...`), 403 `tool_call_blocked`, 404 `not_found`, 500 `tool_error`. `tools-invoke-shared.ts:281-283, 555-560, 645-657`; `docs/gateway/tools-invoke-http-api.md:144-155` [V].
- Note: the harness should parse `result.details` (preferred) or `JSON.parse(result.content[0].text)`. [V both exist]

## 3. decisionModel resolution and the typed-only call

### 3.1 Resolution

- `resolveDecisionModelSetting(config, agentId)` = `agents.entries.<id>.decisionModel ?? agents.defaults.decisionModel`, then `parseProviderModelRef`. Unset agent inherits defaults; empty string on the agent disables; unset/empty default leaves the role off. `src/agents/decision-model-setting.ts:5-11`; `docs/concepts/decision-models.md:148-150` [V].
- No automatic fallback to a conversational model. `docs/concepts/decision-models.md:149-150` [V].
- The tool reads the live config again at execution time (`getRuntimeConfig()`), and the trusted bound `agentId` selects provider/model; the tool input cannot override it. `decision-tool.ts:87-101`; docs `decision-models.md:211-213` [V].
- Selector for our provider: `vci-router/routing-facts` (provider id `vci-router`, model `routing-facts`). `README.md:66`; `openclaw.plugin.json:98-105`; `src/decisions.ts:23` [V]. Timeout: tool passes `timeoutMs: 30_000`; plugin caps at `min(requestTimeoutMs, remaining deadline)`. `decision-tool.ts:92-98`; `decisions.ts:178-184` [V].
- Mind the schema cap: `requestTimeoutMs` max 30000. `openclaw.plugin.json:90-95` [V].

### 3.2 Exact acceptance rules of `vci-router` (`extensions/vci-router/src/decisions.ts`)

All of `plan()` (`decisions.ts:55-102`) [V]:

- `state` must be text and non-blank, else `unsupported-input` (`:56-58`).
- Every question must be `type: "choice"` (`:66-68`).
- Allowed ids and EXACT label sets (order-free, `sameLabels` `:46-48`, sets `:29-35`, protocol labels `src/protocol.ts:3-33`):
  - `intent`: conversation, code_explanation, code_generation, bug_fix, refactor, repository_analysis, feature_development, testing, documentation, security_review, devops, database, off_scope, unsafe_request, permission_bypass, unclear
  - `level`: easy, medium, hard, none
  - `time`: short, medium, long, none
  - `unclear`: ambiguous_request, conflicting_instructions, clear
  - `application`: your 1..8 application names PLUS the literal `none` (must be present; each name <= 64 chars) (`:70-79`, `MAX_APPLICATIONS = 8`)
  - `error_class`: auth, quota_exhausted, rate_limited, busy, billing_required, capability_mismatch, context_limit, other
- Route facts (`intent`, `level`, `time`, `unclear`, `application`) are one worker request; `error_class` is a separate request and must not be mixed with the others (`:90`). `error_class` state is the provider error text (`:94-95`).
- Any other id, other label set, mixed batch, non-choice, or reasoning mode other than `auto`/unset returns `unsupported-input` (`:175-177`). Max 6 questions (manifest `limits.maxQuestions: 6`), `choice` min 2 / max 16 options (manifest) [V]. The `application` list can have up to 9 labels (8 + none) but the manifest `maxOptions: 16` allows that [V].
- `instructions` and criterion descriptions are NOT forwarded to the worker; the rubric lives in the worker (`decisions.ts:28`; README:23-26) [V]. Use the label as the description.
- Answer: `{ type: "choice", choice: <label> }` per asked id; `application` answer is the offered app name or `none`; `unclear` answers `clear` when clear (`decisions.ts:109-131`) [V].
- Invalid/incomplete worker output yields `unavailable/invalid-response` and is never repaired (`:198-200`) [V].

### 3.3 Why plain-language "bool/score" questions will not work

`vci-router` has no boolean/score; sending one gives `unsupported-input`. Capability guidance in the tool description is built from the manifest's declared capabilities (`decision-tool.ts:30-69`) [V].

## 4. Model fallbacks and `x-openclaw-model` allowlist

Fallbacks:

- Defaults: `agents.defaults.model = { primary: "provider/model", fallbacks: ["provider/model", ...] }` (string form = primary only). `docs/gateway/config-agents/models.md:12-24, 66-68` [V].
- Per agent: `agents.entries.<id>.model` string = strict primary with NO fallback; `{ primary }` is also strict; `{ primary, fallbacks: [...] }` opts in; `fallbacks: []` makes strict explicit. `docs/gateway/config-agents/entries-and-multi-agent.md:77` [V]. Since the harness probably wants fallback, set `fallbacks` explicitly on `agents.entries.harness.model`.
- Each fallback gets a fresh timeout budget. `models.md:64` [V].
- Fallbacks are retained in model visibility for automatic failover but not user-selectable unless the policy allows them. `src/agents/model-selection-shared.ts:1385-1389`; `src/agents/model-visibility-policy.ts:22-42` [V].
- Whether an `x-openclaw-model` override still runs the configured fallbacks when the override fails: [G] (not traced).

`x-openclaw-model` header:

- Only on the OpenAI-compatible endpoints; value is a `provider/model` or a bare id. Shared-secret bearer callers can use it directly. `docs/gateway/openai-http-api.md:93, 265` [V].
- Validation `resolveOpenAiCompatModelOverride`: request `model` must be `openclaw`, `openclaw/default` or `openclaw/<agentId>` else 400 `Invalid \`model\`...`; header parsed with `parseModelRef`; then `createModelVisibilityPolicy(...).policy.allows(parsed)` else error `Model '<provider/model>' is not allowed for agent '<id>'.`. `src/gateway/http-utils.ts:152-211` [V].
- The allowlist is `modelPolicy.allow`: aliases, exact `provider/model`, trailing wildcards (`openai/*`). Omit or `[]` = allow any. `agents.entries.*.modelPolicy.allow` replaces the default for that agent; explicit empty list = allow-any for that agent. `docs/gateway/config-agents/models.md:128` [V]; resolution order agent policy, then `agents.defaults.modelPolicy.allow`, then legacy `agents.defaults.models` keys: `src/agents/model-selection-shared.ts:1206-1246` [V]. Config paths: `src/config/zod-schema.agent-defaults-base.ts:66`, `src/config/zod-schema.agent-entry-base.ts:101` [V].
- WARNING: legacy `agents.defaults.models` entries (aliases/params) can act as an allowlist only when no `modelPolicy.allow` is set (`model-selection-shared.ts:1234-1244`), whereas the current doc says "Adding entries does not restrict model overrides" (`models.md:123`). Set `modelPolicy.allow` explicitly to avoid ambiguity [V on code path, doc and code partly disagree: G on which wins in your build].
- The default and fallbacks are in the policy's `configuredKeys` but the allowlist check is `policy.allows`; to be safe list the primary and every fallback in `allow` as well [G].

## 5. Config format, env vars, headless start with isolated state

- Config is optional JSON5 (comments and trailing commas allowed), default `~/.openclaw/openclaw.json`. `docs/gateway/configuration.md:10` [V].
- `OPENCLAW_CONFIG_PATH`: config file path override; `OPENCLAW_STATE_DIR`: state dir override (both expand `~`); `OPENCLAW_HOME`: replaces the home dir for path defaults; `OPENCLAW_PROFILE`: `~/.openclaw-<profile>`. Explicit state/config vars win. `docs/help/environment.md:39-41, 48, 371, 390-392` [V]. `OPENCLAW_GATEWAY_PORT` overrides the port (`:120`), `OPENCLAW_GATEWAY_TOKEN` is the token (`docs/gateway/openai-http-api.md:62`) [V]. A workspace-local `.env` drops the whole `OPENCLAW_*` namespace, so set these in the process environment, not a project `.env` (`environment.md:371`) [V].
- Start command: `openclaw gateway run` (alias `openclaw gateway`). Flags: `--port <port>` (default 18789), `--bind loopback|lan|tailnet|auto|custom` (default loopback), `--auth none|token|password|trusted-proxy`, `--token <token>`, `--password`, `--allow-unconfigured`, `--dev`, `--force`, `--verbose`. `docs/cli/gateway/running.md:15-17, 49-109` [V].
- Refuses to start unless `gateway.mode=local` is set; `--allow-unconfigured` bypasses. Binding beyond loopback without auth is blocked. `running.md:26, 34-35` [V].
- `--force` kills an existing listener on the port; in a non-interactive shell it refuses to kill a verified Gateway; use a free port and an isolated profile/state dir instead (`running.md:108`) [V]. Never use `--force` on the user's real port.
- Gateways sharing a state dir must share one owner (lock). Use a separate `OPENCLAW_STATE_DIR` per instance. `running.md:157-161` [V].
- From a source checkout use `pnpm openclaw gateway run ...` (never `node --import tsx src/index.ts`). `AGENTS.md` (execution discipline, "CLI") [V].
- `openclaw gateway run` in the foreground does not die with its launcher; use `exec`/signal forwarding. `running.md:40` [V].
- Not verified: whether Windows needs `openclaw.cmd` vs the PowerShell shim. The doc states Restricted execution policy blocks the npm `openclaw.ps1` shim and recommends `openclaw.cmd` (`running.md:153`) [V on that statement].

PowerShell example (isolated, not started by this task):

```powershell
$env:OPENCLAW_STATE_DIR  = "C:\REA-ClaudeCode\harness-studio\.openclaw-harness-state"
$env:OPENCLAW_CONFIG_PATH = "C:\REA-ClaudeCode\harness-studio\.openclaw-harness-state\openclaw.json5"
$env:OPENCLAW_GATEWAY_TOKEN = "<random-secret>"
openclaw.cmd gateway run --port 18890 --bind loopback --auth token --verbose
# from a source checkout: pnpm openclaw gateway run --port 18890 --bind loopback --auth token --verbose
```

Whether a config path with a `.json5` extension is accepted (versus `openclaw.json`) is [G]; the documented default name is `openclaw.json`, which is JSON5-parsed, so use `openclaw.json` to be safe.

## 6. Ready-to-use config draft (`openclaw.json`, JSON5)

Fill every `<...>` placeholder. Provider credentials are configured separately (Models page / `.env` in the state dir), not here.

```json5
{
  gateway: {
    mode: "local",                       // required to start without --allow-unconfigured [V running.md:26]
    port: 18890,
    bind: "loopback",
    auth: { mode: "token" },             // token from OPENCLAW_GATEWAY_TOKEN [V openai-http-api.md:62]
    http: {
      endpoints: {
        chatCompletions: { enabled: true },   // off by default [V openai-http-api.md:8, 25-35]
      },
    },
    tools: {
      // extra blocks over POST /tools/invoke on top of the default deny list [V tool-resolution.ts:303-306]
      deny: ["browser", "message", "web_fetch", "web_search"],
      // allow: left unset; decision_evaluate is not on the default deny list [V dangerous-tools.ts:12-51]
    },
  },

  plugins: {
    entries: {
      "vci-router": {
        enabled: true,
        config: {
          python: "python",
          cwd: "C:/REA-ClaudeCode/harness-studio",
          backend: "hf-llm",
          model: "Qwen/Qwen2.5-1.5B-Instruct",
          threads: 4,
          startupTimeoutMs: 120000,
          requestTimeoutMs: 20000,
        },
      },
    },
  },

  agents: {
    ownership: "explicit",
    defaults: {
      // global decision model; harness overrides to "" below
      decisionModel: "vci-router/routing-facts",
      // x-openclaw-model allowlist (default for every agent) [V models.md:128]
      modelPolicy: {
        allow: ["<provider>/<primary-model>", "<provider>/<fallback-model>"],
      },
    },
    entries: {
      // External-harness chat agent: no built-in tools at all.
      harness: {
        workspace: "C:/REA-ClaudeCode/harness-studio/.openclaw-harness-state/workspace-harness",
        model: {
          primary: "<provider>/<primary-model>",
          fallbacks: ["<provider>/<fallback-model>"],   // omit/[] = strict, no fallback [V entries-and-multi-agent.md:77]
        },
        decisionModel: "",                // disables decision_evaluate for this agent [V decision-model-setting.ts:5-11]
        modelPolicy: { allow: ["<provider>/<primary-model>", "<provider>/<fallback-model>"] },
        tools: { deny: ["*"] },           // match-all deny; client function tools are still added [V glob-pattern.ts:16, attempt-client-tools.ts:195-200]
      },

      // Router/brain agent: only decision_evaluate, used via POST /tools/invoke.
      brain: {
        workspace: "C:/REA-ClaudeCode/harness-studio/.openclaw-harness-state/workspace-brain",
        model: "<provider>/<primary-model>",     // not used for chat; still required to exist [G]
        decisionModel: "vci-router/routing-facts",
        tools: { allow: ["decision_evaluate"] },
      },
    },
  },
}
```

Notes on the draft:

- `agents.entries.<id>.tools.allow` plus `profile` or `alsoAllow` in the same scope: only `allow` is used above, so the allow/alsoAllow conflict rule does not trigger [V zod-schema.agent-runtime.ts:588-592].
- Because `agents.ownership: "explicit"` with two agents has no implicit default, every call must name the agent: chat uses `model: "openclaw/harness"`, tools/invoke uses `"agentId": "brain"` [V entries-and-multi-agent.md:76, 143].
- Strictness: the config schema is strict (unknown keys fail validation). Validate with `openclaw config validate` (not run here) [G on exact subcommand name].
- `workspace` for each agent should be separate; the `harness` workspace will be given bootstrap files by OpenClaw on first use [G].
- Model/provider names and credentials are placeholders. The decision provider needs no credential: it supplies a synthetic local auth marker `vci-router-local`. `decisions.ts:150-159`; manifest `nonSecretAuthMarkers` [V].

## 7. Example requests

### 7.1 `decision_evaluate` with typed choice questions (route facts), PowerShell-safe curl

```bash
curl -sS http://127.0.0.1:18890/tools/invoke \
  -H "Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "tool": "decision_evaluate",
    "agentId": "brain",
    "args": {
      "state": "Fix the failing login test in the auth module and explain the cause.",
      "questions": {
        "intent": {
          "type": "choice",
          "criteria": {
            "conversation": "conversation", "code_explanation": "code_explanation",
            "code_generation": "code_generation", "bug_fix": "bug_fix", "refactor": "refactor",
            "repository_analysis": "repository_analysis", "feature_development": "feature_development",
            "testing": "testing", "documentation": "documentation", "security_review": "security_review",
            "devops": "devops", "database": "database", "off_scope": "off_scope",
            "unsafe_request": "unsafe_request", "permission_bypass": "permission_bypass",
            "unclear": "unclear"
          }
        },
        "level": {
          "type": "choice",
          "criteria": { "easy": "easy", "medium": "medium", "hard": "hard", "none": "none" }
        },
        "time": {
          "type": "choice",
          "criteria": { "short": "short", "medium": "medium", "long": "long", "none": "none" }
        },
        "unclear": {
          "type": "choice",
          "criteria": {
            "ambiguous_request": "ambiguous_request",
            "conflicting_instructions": "conflicting_instructions",
            "clear": "clear"
          }
        },
        "application": {
          "type": "choice",
          "criteria": { "claude-code": "claude-code", "codex": "codex", "none": "none" }
        }
      }
    }
  }'
```

Expected 200 body shape (values illustrative; shape from `decision-tool-contract.ts:147-163`, `decisions.ts:109-131`):

```json
{
  "ok": true,
  "result": {
    "content": [{ "type": "text", "text": "{\"status\":\"ok\",...}" }],
    "details": {
      "status": "ok",
      "result": {
        "model": "routing-facts",
        "answers": {
          "intent": { "type": "choice", "choice": "bug_fix" },
          "level": { "type": "choice", "choice": "medium" },
          "time": { "type": "choice", "choice": "short" },
          "unclear": { "type": "choice", "choice": "clear" },
          "application": { "type": "choice", "choice": "claude-code" }
        },
        "metadata": { "backend": "hf-llm", "workerModel": "Qwen/Qwen2.5-1.5B-Instruct", "latencyMs": 412 }
      },
      "provenance": { "providerId": "vci-router", "rubricVersion": "decision-v1-<24 hex>", "runtimeGeneration": "<opaque>" }
    }
  }
}
```

If the worker is down or the batch is outside the allowed vocabulary, expect HTTP 200 with `details: { "status": "unavailable", "reason": "transport" | "unsupported-input" | "invalid-response" | ..., "guidance": "..." }`.

Error-class request (separate call, `state` = provider error text):

```bash
curl -sS http://127.0.0.1:18890/tools/invoke -H "Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN" -H "Content-Type: application/json" -d '{
  "tool":"decision_evaluate","agentId":"brain",
  "args":{"state":"429 Too Many Requests: rate limit exceeded","questions":{"error_class":{"type":"choice","criteria":{
    "auth":"auth","quota_exhausted":"quota_exhausted","rate_limited":"rate_limited","busy":"busy",
    "billing_required":"billing_required","capability_mismatch":"capability_mismatch","context_limit":"context_limit","other":"other"}}}}}'
```

### 7.2 Harness chat with client function tools only

```bash
curl -sS http://127.0.0.1:18890/v1/chat/completions \
  -H "Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN" -H "Content-Type: application/json" \
  -H "x-openclaw-model: <provider>/<primary-model>" \
  -d '{
    "model": "openclaw/harness",
    "messages": [{"role":"user","content":"Run the tests"}],
    "tools": [{"type":"function","function":{"name":"harness_run_tests","description":"Run the project tests","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}],
    "tool_choice": "auto"
  }'
```

Response: `choices[0].finish_reason = "tool_calls"`, `choices[0].message.tool_calls[]` with `id`, `type:"function"`, `function.name`, `function.arguments` (JSON string); continue with a `role:"tool"` message carrying the matching `tool_call_id` (`docs/gateway/openai-http-api.md:222-242`) [V]. Use a client tool name that is not a built-in or reserved name.

## 8. Open items / guesses to prove with one isolated live run

1. Whether `deny: ["*"]` on the agent also hides plugin/MCP tools in every code path (the matcher says yes: `tool-policy-match.ts:60-65`; whole pipeline not traced) [G].
2. Whether the `x-openclaw-model` override triggers the agent's configured fallbacks on failure [G].
3. Whether `plugins.allow` or an install step is needed for `vci-router` in your build beyond `plugins.entries.vci-router.enabled` [G].
4. Exact CLI name for offline config validation [G].
5. `isKnownCoreToolId("decision_evaluate")` (decides whether `/tools/invoke` adds the requested name to `alsoAllow`): the tool is in `CORE_TOOL_DESCRIPTIONS` (`src/agents/tool-catalog.ts:55`) [V], so it is treated as core; the actual helper was not read [G].
6. Per project rules, restarting/modifying a Gateway you did not create needs approval; run the isolated instance only on a free port with its own `OPENCLAW_STATE_DIR` [V from `AGENTS.md` Authority and safety].
