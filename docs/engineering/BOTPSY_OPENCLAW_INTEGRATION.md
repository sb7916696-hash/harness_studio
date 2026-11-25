# BotPsy-0.8B as the lightweight VCI brain inside OpenClaw

Status 2026-11-23. Everything below was run on this PC (Windows 11, Intel Core 5 210H, 8 cores / 12 threads, 15.7 GB RAM, no discrete GPU).
Evidence for each step is in `LIVE_OPENCLAW_TEST_REPORT.md`. Headline: the decision path (`decision_evaluate` -> `vci-router` -> BotPsy via
llama.cpp -> deterministic policy) is live and verified. BotPsy also produces real structured tool calls that OpenClaw receives and executes, but
it authors the nested `decision_evaluate` arguments correctly in only some turns (1 of 3 clean runs), so the harness must keep calling
`decision_evaluate` itself over `/tools/invoke` (it does). Do not treat the model as a reliable autonomous tool caller for this schema.

## 1. Model (verified on the Hub, downloaded, hashed)

| Item | Value |
|---|---|
| Model id | `qvac/BotPsy-0.8B` (base Qwen3.5-0.8B, Qwen3.5 hybrid Gated DeltaNet + gated attention, text-only use), 752 M parameters (strictly < 1B) |
| Weights repo / revision | `qvac/BotPsy-0.8B` @ `24561e9681643eaf807fc28b0875210cb17f89c1` (2026-11-11) |
| GGUF repo / revision | `qvac/BotPsy-0.8B-GGUFs` @ `17bb36aa29c58fcde8e321aaaad3f2f7372aa655` (2026-11-11) |
| File used | `botpsy-0.8b-q8_0.gguf`, 811,843,040 bytes (Q8_0) |
| sha256 | `3ad45ab73cc5a45a200cda373f9cf7262741cc005b6e32b3a6221cb0c28e06be` (matches the Hub LFS hash; recomputed locally after download) |
| Local path | `D:\models\botpsy-0.8b\botpsy-0.8b-q8_0.gguf` (outside the repo; HF metadata in `D:\models\botpsy-0.8b\hf-meta\`) |
| Other GGUFs available | `q4_k_m-imat` 529,296,960 B (sha256 482db2dfdbc8...), `bf16` 1,516,744,160 B. Q4_K_M was not benchmarked here, so Q8_0 stays |
| Licence | Apache-2.0 (Tether Data; base Qwen3.5-0.8B also Apache-2.0). Training data attributions: repo `ATTRIBUTIONS.md` |
| Context | model `max_position_embeddings` 262144. Served with `--ctx-size 16384` (see section 4) |
| Chat template | embedded in the GGUF, Qwen3.5 style (ChatML, `<tool_call>` XML). llama-server `/props`: `supports_tools`, `supports_tool_calls`, `supports_parallel_tool_calls`, `supports_object_arguments` all true. Template thinks by default; we run `--reasoning off` |
| Sampling (model card) | temperature 0.3, top_p 0.95, top_k 20, presence_penalty 1.5. Set as server defaults; the decision backend overrides to greedy |
| Runtime | llama.cpp `llama-server` 0.4.1-dev, build 10991 (commit 930e2fa59), winget `ggml.llamacpp`, Vulkan + CPU backends present, run CPU-only (`-ngl 0`) |
| Measured | RSS about 1.5 GB (Q8_0 + 16k KV), decode about 20 tok/s in server (llama-bench `-ngl 0` 25 tok/s, iGPU Vulkan 14-21), prompt eval 90-130 tok/s |

## 2. Where it plugs in (decisions)

OpenClaw has two separate model paths and BotPsy is wired into both without adding a provider or a second router:

1. **Chat / tool path** (the `brain` agent as an agent): OpenClaw's own `llama-cpp` provider in "existing llama-server" mode
   (`models.providers.llama-cpp`, `baseUrl http://127.0.0.1:8089/v1`, model `botpsy-0.8b`) and `agents.entries.brain.model = llama-cpp/botpsy-0.8b`.
   No new provider id. `localService` is deliberately not used (that is the managed mode with OpenClaw's pinned installer); the process is started by
   `openclaw-config/start-botpsy-llama-server.ps1`.
2. **Typed decision path** (`decision_evaluate`, `agents.*.decisionModel = vci-router/routing-facts`): OpenClaw documents that decision models are
   separate from chat models (they never appear in the chat/primary pickers), so a chat model cannot be named there. The existing `vci-router`
   decision provider spawns the Python worker; the worker got one new backend, `llama-server`
   (`vci_brain/inference/backends/llama_server.py`), which asks the SAME resident llama-server. Result: one model in memory, one routing brain, plugin
   code, worker protocol, reply schemas, `decision_evaluate` API, `brain.ts`/`policy.ts` untouched. The old backends `vci`, `hf-llm`, `gliclass`, `fake`
   stay registered for compatibility and tests only; only one default is configured (`llama-server`).

Deterministic checks stay authoritative:
- The reply is grammar-constrained (GBNF from the closed vocabulary), then validated by the existing `validate_reply`, then turned into the
  decision by the deterministic policy (`integration/resolve.py`, refusal corroboration unchanged).
- A `named` application that is not literally in the request text is dropped (hallucination guard, counted in `backend.guarded`).
- Confidence = the model's own probability for the categorical fields (intent, unclear, named, class, template), taken from llama.cpp logprobs;
  grammar-forced tokens and the soft level/time fields are ignored. Below `VCI_LLAMA_MIN_CONFIDENCE` (default 0.50) the backend raises
  `low_confidence`, the worker answers `ok:false`, the plugin answers `unavailable`, and the harness uses its rule-based policy.
- Non-JSON text, a label outside the vocabulary, HTTP error, timeout (25 s, below the plugin's 30 s cap) or an unreachable server do the same.
  Only a loopback server URL is accepted.

## 3. Files changed / added

| File | Change |
|---|---|
| `vci_brain/inference/backends/llama_server.py` | NEW backend `llama-server` (grammar, few-shots, confidence gate, name guard, loopback check) |
| `vci_brain/inference/backends/prompts.py` | NEW: `ROUTE/ERROR/BRIEF_SYSTEM`, `user_turn` moved verbatim out of `hf_llm.py` so an HTTP-only backend can import them without torch |
| `vci_brain/inference/backends/hf_llm.py` | imports those names from `prompts.py` (re-exported, behaviour unchanged) |
| `vci_brain/inference/backends/__init__.py` | registers `llama-server` |
| `vci_brain/inference/tests/test_llama_server_backend.py` | NEW, 11 offline tests against a stub llama.cpp HTTP server |
| `openclaw-config/openclaw.template.json5` | provider, brain model, decision backend, `tools.toolSearch:false`, `localModelLean` |
| `openclaw-config/start-botpsy-llama-server.ps1` | NEW launcher (idempotent, hidden, loopback, logs in `D:\models\botpsy-0.8b\logs`) |
| `.openclaw-harness-state/openclaw.json` | same targeted changes applied to the live isolated state (backup: `D:\recovery\backups\openclaw-config-20261122-153137\`) |

`openclaw-config/openclaw.harness.json5` (older example) was left untouched. No OpenClaw source was modified. `scripts/openclaw/sync-plugin.mjs`
(run by `npm run stack`) reported "1 copied" into `extensions/vci-router` on the first start; the plugin source in this repo was not edited by me
(another change in the repo, synced as designed).

## 4. Exact configuration used

llama-server (via the launcher):

```
llama-server --model D:\models\botpsy-0.8b\botpsy-0.8b-q8_0.gguf --alias botpsy-0.8b --host 127.0.0.1 --port 8089 \
  --ctx-size 16384 --jinja --reasoning off --threads 6 -ngl 0 --temp 0.3 --top-p 0.95 --top-k 20 --presence-penalty 1.5
```

OpenClaw (`.openclaw-harness-state/openclaw.json`, validated with `openclaw config validate`):

```json5
models: { mode: "merge", providers: { "llama-cpp": {
  baseUrl: "http://127.0.0.1:8089/v1", api: "openai-completions", apiKey: "llama-cpp-local", timeoutSeconds: 300,
  models: [{ id: "botpsy-0.8b", name: "BotPsy 0.8B (Q8_0)", reasoning: false, input: ["text"],
             cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 2048,
             compat: { supportsTools: true } }] } } },
plugins: { entries: { "vci-router": { enabled: true, config: { python: "python", cwd: "<repo>", backend: "llama-server",
  model: "http://127.0.0.1:8089", threads: 4, startupTimeoutMs: 120000, requestTimeoutMs: 30000 } } } },
tools: { toolSearch: false },
agents: { defaults: { decisionModel: "vci-router/routing-facts" }, entries: { brain: {
  decisionModel: "vci-router/routing-facts", model: { primary: "llama-cpp/botpsy-0.8b" },
  experimental: { localModelLean: true }, tools: { allow: ["decision_evaluate"] } } } }
```

Why these values:
- **Context 16384 of 262144.** Measured OpenClaw agent prompt for the brain agent is about 7.9k tokens (system prompt, bootstrap files, the
  single tool schema); reserve 4096 for output/compaction leaves about 4k for history. Prefill on this CPU is 90-130 tok/s, so the cold first turn is about
  60 s and later turns reuse the prompt cache. Raising the window only costs KV memory and cold-start time; it adds no capability for this brain.
  The decision path uses about 1.7k tokens per request (system + 8 few-shots + request), also cached.
- **`tools.toolSearch:false` + `localModelLean`.** With Tool Search left automatic (it is on for local models) the model saw only
  `tool_search/tool_describe/dispatch_action` and never reached `decision_evaluate` (measured). The brain agent exposes exactly one tool, so a direct
  schema is the smaller surface. `toolSearch` is a global key (a per-agent key is rejected by the schema); the isolated state has one agent.
- **`--reasoning off`.** The template thinks by default; thinking made a tool turn 4-10 s instead of 1.3-1.6 s.
- **Q8_0, not Q4_K_M.** 0.8 GB and about 1.5 GB resident are no problem on 15.7 GB, so there is no memory reason to lose precision.

## 5. Tool calling verification (summary; details in the test report)

- llama.cpp native parser (`--jinja`): `tool_choice` `auto` and `required` both returned genuine `tool_calls` with valid JSON arguments (no raw
  `<tool_call>` text anywhere), so no template or parser patch and no text-to-tool wrapper exists or was needed.
- Through OpenClaw (`openclaw agent --agent brain`): BotPsy emitted real `toolCall` blocks for `decision_evaluate`; OpenClaw executed them against the
  `vci-router` provider (answers recorded in the session transcript). One run produced valid arguments and got a real answer
  (`level: easy`, backend `llama-server`, 1577 ms). Other runs mangled the nesting (`questions.type` instead of the question id, `state` as an object or a
  quoted string). Same-prompt reliability in 3 clean runs: 1 success, 2 failures (one produced no tool call).
- Consequence: the `decision_evaluate` caller of record is the harness (`packages/server/src/openclaw/*`), which builds the arguments deterministically. BotPsy
  fills in the labels; it does not author the call.

## 6. Known limits and honest caveats

- BotPsy is tuned for tool use, not routing classification. On a 15-prompt probe it was right on bug fix, unsafe, permission bypass, database, devops, docs,
  security, greeting; it labelled "pasta recipe" `unclear` instead of `off_scope`, called "Refactor the payments module, use claude-code" a
  `code_explanation`, and does not reliably pick an explicitly named application (the old trained `vci` checkpoint was purpose-built for this). The
  policy engine and corroboration make wrong-but-legal labels low-risk; they do not make them right. If routing accuracy matters more than footprint, keep
  `vci` as the decision backend and use BotPsy only for the chat/tool path (a one-line config change).
- The few-shot examples are hand-written: the recovered repo has no `train.jsonl` (the `hf-llm` backend's source of shots).
- Latency: warm 1.0-2.4 s per decision; first request after a server (re)start or cache eviction 10-15 s (re-prefilling about 1.7k tokens). Inside the 30 s cap.
- `npm run stack` does not start llama-server (`scripts/stack.mjs` is outside this task's scope). Start it with the launcher first, otherwise the brain
  answers `unavailable (transport)` and the harness uses its rules (this is the safe default).
- `vci_brain/tests/unit/test_constrained.py::test_an_untrained_model_still_writes_only_valid_replies` errors because
  `vci_brain/tokenizer/vocabulary/v0/tokenizer_meta.json` is missing from the recovered tree. Pre-existing, unrelated.

## Update 2026-11-25: default brain is now Qwen3.5 4B; BotPsy is the documented fallback

Measured on a 110-item hand-labelled set (70 held-out, local live, llama.cpp b10991, CPU): BotPsy 0.8B held-out intent 0.51, decision 0.73, nested
`decision_evaluate` arguments 0/48 valid; Qwen3.5 4B Q4_K_M intent 0.99, level 0.98, named-app recall 1.00, decision 0.86, tool arguments 45/48, median 5.3 s per
decision, 4.1 GB RSS. Full evidence, intervals, calibration, blocked and not-evaluated candidates: `docs/engineering/live/brain-model-selection.md`.

* Same architecture: OpenClaw `llama-cpp` provider (existing llama-server mode) + vci-router backend `llama-server`; only the served model changed
  (`openclaw-config/brain-models.json` `default: qwen3.5-4b`, provider model id and brain primary `llama-cpp/qwen3.5-4b`).
* Fallback: `BRAIN_MODEL=botpsy-0.8b` (launcher) and the matching provider model id / primary in the OpenClaw config.
* The earlier statements above about BotPsy latency (1.0-2.4 s warm) remain true for BotPsy; Qwen3.5 4B is 3x slower but far more accurate.
* New: failure `cause` (additive), diagnostics file `.openclaw-harness-state/vci-router-failures.jsonl`, `VCI_LLAMA_WAIT_S`: see `openclaw-plugin/vci-router/README.md`.
  Live-observed with Qwen3.5 4B: timeout, unreachable, circuit_open (Gateway chain), low_confidence (worker level).
* `scripts/stack.mjs` needs `BOTPSY_LOG_DIR` set with forward slashes (its default path string loses its backslashes); see the selection document.
