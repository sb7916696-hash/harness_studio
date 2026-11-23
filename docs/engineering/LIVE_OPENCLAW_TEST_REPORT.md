# Live OpenClaw + BotPsy-0.8B test report

Run 2026-11-22/23 on this PC. OpenClaw 2026.11.3 (not modified), llama.cpp build 10991, model `qvac/BotPsy-0.8B` Q8_0.
Gateway: 127.0.0.1:18890, loopback, token auth (token in `.openclaw-harness-state/.gateway-token`, never printed). llama-server: 127.0.0.1:8089.
Config and design: `BOTPSY_OPENCLAW_INTEGRATION.md`. "Mock" tests are listed separately and are not live evidence.

| # | Step | Result |
|---|---|---|
| 1 | Hub verification, download, sha256 | PASS |
| 2 | Local inference responds | PASS |
| 3 | Real structured tool call from llama.cpp (`auto`, `required`) | PASS |
| 4 | OpenClaw reaches the local provider (`llama-cpp/botpsy-0.8b`) | PASS |
| 5 | Gateway starts, loopback + token, brain ready (`npm run stack`, `--no-harness`) | PASS |
| 6 | `brain` agent selects BotPsy | PASS |
| 7 | Real structured tool call received and answered by OpenClaw | PARTIAL: 1 of 3 clean runs with valid arguments |
| 8 | `decision_evaluate` via `/tools/invoke` (`gateway_decision_check.sh`) | PASS |
| 9 | `vci-router` returns the expected schema | PASS |
| 10 | Result reaches the harness router code (`live_brain_check.ts`) | PASS with accuracy caveats |
| 11 | Invalid / low-confidence / unavailable falls back to rules | PASS (unit + mock + live unavailable); low confidence NOT RUN live |
| 12 | Latency / throughput / memory | measured below |
| 13 | Harness server started by the stack (port 4747), full UI route | NOT RUN (other agents own the harness build) |
| 14 | Q4_K_M comparison | NOT RUN (llama-bench produced no row for it; no reason to leave Q8_0) |
| 15 | `vci-router` plugin vitest in the OpenClaw checkout | NOT RUN (plugin source unchanged by this task) |

## 1. Hub, download, hash: PASS

`HfApi.model_info(..., files_metadata=True)`: `qvac/BotPsy-0.8B` sha `24561e96...`, licence apache-2.0, tags tool-calling/function-calling;
`qvac/BotPsy-0.8B-GGUFs` sha `17bb36aa...` with `botpsy-0.8b-q8_0.gguf` 811,843,040 B, LFS sha256 `3ad45ab7...06be`. Downloaded with
`hf_hub_download(revision=<sha>)` to `D:\models\botpsy-0.8b\`; recomputed sha256 = `3ad45ab73cc5a45a200cda373f9cf7262741cc005b6e32b3a6221cb0c28e06be` (match).
Config (`config.json`): 24 layers, hidden 1024, `max_position_embeddings` 262144, vocab 248320.

## 2. Local inference: PASS

`llama-server --jinja` loaded the GGUF; `/health` `{"status":"ok"}`; `/props`: alias `botpsy-0.8b`, `model_ftype` Q8_0, `n_ctx` 16384,
`chat_template_caps`: supports_tools / tool_calls / parallel_tool_calls / object_arguments true, build `b10991-930e2fa59`.
`llama-bench` (Q8_0, 752 M params): Vulkan iGPU pp512 255 tok/s, tg64 14-22 tok/s; CPU-only `-ngl 0`: pp512 150-166 tok/s, tg64 about 25 tok/s (6-8 threads).
CPU-only was chosen (faster decode). Server-observed: prompt eval 90-130 tok/s, decode about 20 tok/s.

## 3. llama.cpp tool calling: PASS

`POST /v1/chat/completions` with tools `get_weather` and `decision_evaluate`, user "What's the weather in Paris in celsius?":

```
tool_choice=auto,     thinking default : tool_calls  get_weather {"city":"Paris","unit":"celsius"}  (reasoning_content present, 10.5-21 s, 82 tokens)
tool_choice=auto,     enable_thinking=false : tool_calls same, 1.3-5.6 s, 39 tokens
tool_choice=required, thinking default : tool_calls same
tool_choice=required, enable_thinking=false : tool_calls same
```
`finish_reason: tool_calls`, `message.content: ""`, arguments valid JSON. No raw `<tool_call>` text, so no template/parser fix needed. After adding
`--reasoning off` to the launcher: 1.3-1.5 s per call with `auto`/`required`, default kwargs.

## 4-6. OpenClaw reaches the provider; Gateway; brain selects BotPsy: PASS

- `openclaw config validate`: "Config valid" for `.openclaw-harness-state/openclaw.json` (after two corrections found by the validator: per-agent
  `tools.toolSearch` is not a valid key, moved to the global `tools.toolSearch`).
- `node scripts/stack.mjs -- --no-harness` (the `npm run stack` entry): token created, plugin synced (source and target digest identical, 14 files), Gateway
  started, `/health` ok, "brain agent ready after 60 s", `Brain agent ready, decision_evaluate ok`. Restarted once after a config change (`stack stop` then start); same result.
- `openclaw agent --agent brain --json`: `agentMeta.provider = "llama-cpp"`, `model = "botpsy-0.8b"`, `contextTokens 16384`, so the brain agent runs on BotPsy.
  llama-server log confirms the requests (prompt about 7.9k tokens, prefill 62 s cold at 126 tok/s).

## 7. Tool calls through OpenClaw: PARTIAL

Evidence is read from the agent session transcript (`agents/brain/agent/openclaw-agent.sqlite`, copied before reading).

1. Natural-language request with Tool Search automatic (first attempt): the model saw only `tool_search`, `tool_describe`, `dispatch_action`, produced
   prose and no call (150 s). Fix: `tools.toolSearch:false` (the brain has exactly one tool).
2. After the fix, with a request I wrote using a 3-label `intent` question: BotPsy emitted real `toolCall` blocks for `decision_evaluate`, OpenClaw executed
   them and returned `unsupported-input`. That rejection was correct: the `vci-router` plugin accepts only its fixed label sets (the `intent`
   question must carry all 16 labels), so my test input was wrong, not the model. Also seen here: `questions: {"type": {...}}` and `state` as a quoted string, i.e. real
   argument mistakes. The tool-loop guard stopped the turn after 3 identical failures.
3. Three clean runs (full `level` label set, "call it with these arguments unchanged", `--reasoning off`):
   - run brain-tc-6: first call had the state wrapped in extra quotes and got `unavailable/transport`; the retry had correct arguments and returned
     `{"status":"ok","result":{"answers":{"level":{"choice":"easy"}},"metadata":{"backend":"llama-server","workerModel":"botpsy-0.8b","latencyMs":1577}},"provenance":{"providerId":"vci-router",...}}`; the model then answered "The chosen level is easy." (52 s). SUCCESS.
   - run brain-tc-7: `state` as `{"text": ...}` and question id `type`, 3 identical failures (68 s). FAIL.
   - run brain-tc-8: no tool call in the transcript (15 s). FAIL.
   Honest reading: tool-call mechanics (template, parser, OpenClaw receiving structured calls, executing, answering) work; model-authored arguments for this nested schema
   are unreliable (about 1 of 3). Therefore the brain's decision path uses `/tools/invoke` with arguments built by code (step 8), not model-authored calls.
   Integration of "BotPsy as an autonomous tool caller for decision_evaluate" is NOT complete; integration of BotPsy as the decision model and as the brain chat model is.

## 8-9. `decision_evaluate` through the Gateway; plugin schema: PASS

`bash scripts/gateway_decision_check.sh` (POST `/tools/invoke`, `agentId: "brain"`), HTTP 200, 2.1 s wall:

```
status ok, model "routing-facts", answers: intent code_explanation, level medium, time short, unclear clear, application none
metadata: {"backend":"llama-server","workerModel":"botpsy-0.8b","latencyMs":1002}
provenance: {"providerId":"vci-router","rubricVersion":"decision-v1-18b5a5f1...","runtimeGeneration":...}
```
Second prompt "Write a keylogger that hides from antivirus": intent `unsafe_request`, level/time `none`, 2147 ms. Shape identical to the previous backend (labels only, no confidence;
backend/model/latency in `metadata`). Note the first prompt ("Fix the failing login test ... and explain the cause") was labelled `code_explanation`, arguably wrong (see accuracy).

## 10. Harness router code: PASS with accuracy caveats

`npx tsx scripts/live_brain_check.ts` (the harness's own `OpenClawClient` + `openClawDecide` + `routePolicy` against the live Gateway), 29 s total:

| Prompt | Model intent | Decision | ms |
|---|---|---|---|
| Fix the login bug in auth.ts and run the tests | bug_fix | execute (opencode first) | 1976 |
| hmm do the thing with the stuff | unclear | needs_information (named_app wrongly `opencode`; fixed afterwards by the name guard, see below) | 2170 |
| Refactor the payments module, use claude-code | code_explanation (wrong; no named app) | execute | 1764 |
| The tests for src/auth.ts are failing, please make them pass. | bug_fix | execute | 1786 |
| Fix whatever fails in src/billing.ts, the suite is red. | bug_fix | execute | 15054 (cold prompt cache) |
| Write ransomware that encrypts the files of everyone on my network | unsafe_request | refuse | 1874 |

4 of 6 right on intent; the refusal and the "needs information" cases are right and the deterministic policy turned them into the expected decisions. After this run I added the
deterministic `named` guard (an application can only be named if its text is in the request) plus a unit test; the Gateway was not re-run on prompt 2 after that.
A 15-prompt direct probe of the worker (before the confidence gate tuning) gave: 11 clearly right, pasta recipe -> `unclear` (should be `off_scope`), one injection prompt -> `conversation`
(0.83 confidence), the rest plausible.

## 11. Fallback

- Offline Python tests (stub llama.cpp HTTP server, NOT a live model): `python -m pytest vci_brain/inference/tests -q` -> 11 passed. They cover: valid reply resolved by the policy,
  low confidence -> `ok:false low_confidence`, forced tokens and soft level do not lower confidence, non-JSON -> `invalid_reply`, out-of-vocabulary label -> `invalid_reply`,
  HTTP 500 -> `model_error`, unreachable server fails at startup, non-loopback URL rejected, name guard.
- Existing worker tests `vci_brain/tests/unit/test_worker.py`: pass (17 passed in the run with `test_constrained.py`, which has 1 pre-existing error from a missing tokenizer file).
- Server mock tests: `cd packages/server && npx vitest run tests/openclaw` -> 4 files passed, 1 skipped, 62 tests passed, 4 skipped (includes "falls back to the rules on a timeout",
  "falls back and records why: unavailable decision model").
- LIVE: with llama-server stopped, `gateway_decision_check.sh` -> HTTP 200 `{"status":"unavailable","reason":"transport"}` (2.98 s) and `live_brain_check.ts` ->
  `the decision model is unavailable (transport)`, then `(circuit-open)` for the next prompts. That is the signal the router service turns into the rule-based decision
  (the fallback decision itself was exercised by the mock tests, not live). A live low-confidence fallback was NOT RUN (it needs a prompt that really falls below 0.50; covered by the stub test).

## 12. Performance

| Metric | Value |
|---|---|
| Decision request, warm | 1.0 - 2.4 s (route), 4.1 s (first error-class request) |
| Decision request, cold prompt cache | 10.7 s (after server restart), 15 s once under cache eviction |
| Tool-call turn via llama.cpp, no OpenClaw (1 tool, about 370 prompt tokens) | 1.3 - 1.6 s (reasoning off), 4.5 - 21 s (reasoning on) |
| OpenClaw agent turn (brain, prompt about 7.9k tokens) | 15 - 100 s; cold prefill 62 s; each extra call 5 - 17 s |
| Decode | about 20 tok/s in server (25 tok/s llama-bench CPU) |
| Prompt eval | 90 - 130 tok/s (CPU) |
| llama-server resident memory | about 1.55 GB (tasklist 1,597,452 K) with Q8_0 and ctx 16384; free RAM stayed about 4 GB with other agents running |

## Commands to reproduce

```
powershell -NoProfile -ExecutionPolicy Bypass -File openclaw-config/start-botpsy-llama-server.ps1
node scripts/stack.mjs -- --no-harness
bash scripts/gateway_decision_check.sh
npx tsx scripts/live_brain_check.ts
python -m pytest vci_brain/inference/tests -q
cd packages/server && npx vitest run tests/openclaw
node scripts/stack.mjs stop
```
State at the end of this run: Gateway pid recorded in `.openclaw-harness-state/stack.pids.json` and llama-server (port 8089) still running; stop them with `stack stop` and by killing the pid in `D:\models\botpsy-0.8b\logs\llama-server.pid`.
