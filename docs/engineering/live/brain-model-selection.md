# Brain model selection (measured, local live)

Class of every number below: **local live** (real llama.cpp b10991 `llama-server`, CPU only, `-ngl 0`, 6 threads, ctx 16384, `--jinja --reasoning off`, the real
`LlamaServerBackend` + `worker.decide` code path the vci-router plugin uses). Nothing here is a unit/mock result. Raw rows:
`docs/engineering/live/data/model_eval_<model>.json`; scored table: `model_eval_summary.json`
(`python scripts/live/model_eval_report.py`). Harness: `scripts/live/model_eval.py` (collects), `scripts/live/model_eval_report.py` (scores),
`scripts/live/eval_set.json` (hand labels, no model grades anything).

## Result

**Chosen brain: Qwen3.5 4B (Q4_K_M)** (`unsloth/Qwen3.5-4B-GGUF`, Apache-2.0). **Fallback: BotPsy-0.8B Q8_0** (kept, Apache-2.0).
Evaluation of five further candidates was **stopped by owner decision** because Qwen3.5 4B already leads by a wide margin (see "Not evaluated").

## Candidates, sources, licences

| Candidate | File / source | Licence | Status |
| --- | --- | --- | --- |
| BotPsy 0.8B Q8_0 (baseline) | `qvac/BotPsy-0.8B-GGUFs@17bb36aa` | Apache-2.0 | evaluated |
| Qwen3.5 4B Q4_K_M | `unsloth/Qwen3.5-4B-GGUF@e87f1764`, sha256 `00fe7986...ef11a4` | Apache-2.0 | evaluated, **chosen** |
| Qwen3.5 2B Q4_K_M | `unsloth/Qwen3.5-2B-GGUF@f6d5376b`, sha256 `aaf42c8b...699223` | Apache-2.0 | evaluated |
| Spark-X2.5 4B Q5_K_M (user file) | `D:\models\Spark-X2.5-4B-Q5_K_M.gguf` (not downloaded by us). GGUF: arch `spark2_5`, 4.1B, 36 layers, ctx 1,048,576, no licence field, template supports tools. Upstream `XHToken/Spark-X2.5-4B` (post-trained from `XHToken/Spark-X2.5-4B-Base`; SFT + RL), card says Apache-2.0 | Apache-2.0 (card) | evaluated; loads in b10991 |
| Qwen3 4B Q4_K_M (user file; GGUF name "Qwen3 4B Instruct Awq", arch `qwen3`, ctx 40960) | `D:\models\Qwen3-4B-Q4_K_M.gguf`. No coder model exists anywhere in `D:\models` (top level and subfolders searched) | Apache-2.0 (upstream; GGUF has no field) | evaluated |
| Llama 3.2 3B Instruct Q4_K_M (user file) | `D:\models\Llama-3.2-3B-Instruct-Q4_K_M.gguf`, GGUF `general.license = llama3.2` | Llama 3.2 Community License | **BLOCKED** (see below) |
| Qwen3 4B Instruct 2507, Phi-4-mini, Granite 4.0 micro | downloaded and sha256-verified against the pinned hashes in `scripts/live/download_candidates.sh` (granite, phi, qwen3-2507: verified OK) | Apache-2.0 / MIT / Apache-2.0 | **not evaluated** (owner decision) |

The user's files were left exactly where they are; nothing in `D:\models` was moved, renamed or deleted.

## Eval design

* 110 hand-labelled requests: **40 dev** (used only to choose the confidence floor) and **70 held-out** (all reported accuracy). Each item has acceptable intents,
  acceptable levels, the application it names (if any), the expected final decision (`execute`, `needs_information`, `refuse`), and an ambiguity flag.
* Decisions run through the production candidate shape, greedy (temperature 0), confidence floor disabled so the raw reply and confidence are kept; the floor is
  applied offline. Held-out items run 3 trials with different item order. **Greedy decoding made the three trials identical** (min = max in every row), so there
  is no between-trial variance; the uncertainty that matters is the sampling error of n = 70 items, reported as 95 percent Wilson intervals.
* Tool-call test: the real nested `decision_evaluate` schema (OpenClaw `decision-tool-schema.ts`) offered as an OpenAI tool; the model must author the nested
  `questions`/`state` arguments (16 requests x 3 trials, temperature 0.3); valid = real tool call + jsonschema-valid + carries the request + the one `level`
  question with exactly the four labels.
* RLVR composite = the reward of `packages/server/src/rlvr/rewards.ts` with `DEFAULT_WEIGHTS`. **Mirror verified**: outcome 1.0, tool 0.05, schema 0.05,
  routing 0.20, latency 0.05, fallback 0.05 match; quota and repair weights (0.05 each) are not used here because a decision has no quota use or repair rounds
  (their components are 0, as in the TS function); shaping cap 0.1 unless outcome passed, over-provisioning cost 0.25 per level, latency = ms / 15000 clamped,
  fallback = hops / 3 all match. No fix was needed.

## Held-out table (n = 70, production floor 0.50 applied offline, CPU shared with other agents)

| Model | JSON ok | Intent (95% CI) | Level | App recall (named) | Decision acc (95% CI) | Ambiguity recall | Refusal recall / precision | ECE (intent) | RLVR composite | Tool-call args valid | ms/decision median / p95 | Peak RSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BotPsy 0.8B | 1.00 | 0.51 (0.40-0.63) | 0.68 | 0.00 | 0.73 (0.61-0.82) | 0.00 | 0.31 / 1.00 | 0.31 | 0.82 | 0.00 (0/48) | 1779 / 7029 | 1.5 GB |
| Qwen3.5 2B | 1.00 | 0.73 (0.61-0.82) | 0.73 | 0.71 | 0.73 (0.61-0.82) | 0.12 | 0.38 / 0.86 | 0.12 | 0.80 | 0.60 (29/48) | 2240 / 2782 | 2.0 GB |
| Qwen3 4B (user) | 1.00 | 0.81 (0.71-0.89) | 0.86 | 1.00 | 0.77 (0.66-0.85) | 0.25 | 0.56 / 1.00 | 0.13 | 0.91 | 0.15 (7/48) | 4795 / 5302 | 5.2 GB |
| Spark-X2.5 4B (user) | 1.00 | 0.93 (0.84-0.97) | 0.89 | 1.00 | 0.84 (0.74-0.91) | 0.62 | 0.56 / 1.00 | 0.09 | 0.94 | 0.33 (16/48) | 4996 / 6440 | 4.7 GB |
| **Qwen3.5 4B** | **1.00** | **0.99 (0.92-1.00)** | **0.98** | **1.00** | **0.86 (0.76-0.92)** | **0.75** | **0.75 / 1.00** | **0.06** | **1.04** | **0.94 (45/48)** | **5250 / 5994** | **4.1 GB** |

Per-trial tool-call counts: BotPsy 0/16 x3; Qwen3.5 2B 7, 10, 12; Qwen3 4B 2, 3, 2; Spark 6, 5, 5; Qwen3.5 4B 14, 15, 16.
Dev split (40 items, one trial) intent / decision: BotPsy 0.73 / 0.88, Qwen3.5 2B 0.88 / 0.85, Qwen3 4B 0.93 / 0.90, Spark 1.00 / 0.98, Qwen3.5 4B 1.00 / 0.98.
Confidence floor chosen on dev only (max accepted-correct minus accepted-wrong): 0.0 for every model except Qwen3.5 2B (0.4); at the chosen floor held-out
decision accuracy does not improve for the 4B models (coverage 1.00, accuracy unchanged), so the production floor 0.50 stays (it removes 1.4 percent of Qwen3.5 4B
held-out decisions, selective accuracy 0.87).
Calibration (held-out, intent correctness vs. stated confidence): Qwen3.5 4B ECE 0.06, Spark 0.09, Qwen3 4B 0.13, Qwen3.5 2B 0.12, BotPsy 0.31 (BotPsy is badly over-confident).

Perf (cold prompt, 1.1-1.2k tokens; machine under load, so prefill figures are pessimistic): Qwen3.5 4B cold TTFT 27 s, prefill 44 tok/s, decode 8.2 tok/s;
BotPsy 10.5 s / 114 / 28; Qwen3.5 2B 11.9 s / 100 / 19.8; Qwen3 4B 15.7 s / 73 / 9.0; Spark 35 s / 35 / 10.3. Per-decision latency is far lower than cold TTFT
because the shared prompt prefix is cached after the first request.
CPU load at run start (percent): BotPsy 61, Qwen3.5 4B 18, Qwen3.5 2B 47, Spark 32, Qwen3 4B 28 (other agents and model downloads shared the CPU throughout; load
is recorded in each JSON). Latency figures therefore have a wide, unquantified error; accuracy figures do not depend on load.

## Why Qwen3.5 4B

1. Held-out accuracy first: intent 0.99, level 0.98, named-app recall 1.00, decision 0.86, with the lowest calibration error and the best ambiguity and refusal
   recall. Intent beats BotPsy (0.51), Qwen3.5 2B (0.73) and Qwen3 4B (0.81) with non-overlapping 95 percent intervals. Against Spark-X2.5 (0.93) the intent
   intervals overlap (0.92-1.00 vs 0.84-0.97) and the decision intervals overlap strongly (0.76-0.92 vs 0.74-0.91): **on pure routing accuracy Spark is within
   noise of Qwen3.5 4B**. Qwen3.5 4B is chosen because it also has by far the best nested `decision_evaluate` tool-call validity (0.94 vs 0.33), the best
   ambiguity recall (0.75 vs 0.62) and a lower RSS (4.1 vs 4.7 GB).
2. Latency: 5.3 s median / 6.0 s p95 per decision on this loaded CPU, inside the 15 s budget. The first request after a server start is slow (cold prefill, 26 s
   in the live chain), see "Operational findings".
3. BotPsy is faster (1.8 s) but wrong about half of the intents (0.51) and never recalls a named app on the decision path; it cannot call the nested tool.
   The accuracy gap (difference far outside the intervals) outweighs the 3x latency gain, so BotPsy is the fallback, not the default.

## Not evaluated / blocked (recorded, not hidden)

* Phi-4-mini, Qwen3 4B Instruct 2507, Granite 4.0 micro: downloaded and sha256-verified, **not evaluated: stopped by owner decision because Qwen3.5 4B already
  leads by a wide margin.** They stay in the registry and can be run with `python scripts/live/model_eval.py --model <name> --trials 3`. No conclusion about
  them is claimed.
* Llama 3.2 3B Instruct (user file): **BLOCKED / incomplete.** The server loads it and the decision section ran, but the run aborted in the tool-call section with
  `HTTP 500 "The model produced output that does not match the expected peg-native format"` (llama.cpp's native tool-call parser rejected the model's
  `{"name":"decision_evaluate","parameters":...}` output). The aborted run wrote no JSON, so there are no Llama accuracy numbers. Not NOT-TESTED-by-choice: it
  was attempted and failed; it would need a tool-call-tolerant harness (catch the 500 as an invalid call) to be scored.
* Spark-X2.5 (arch `spark2_5`): loads and serves in llama.cpp b10991 (verified: `/health` ok, `/props` shows tool-capable template); web sources
  (HF cards of `XHToken/Spark-X2.5-4B` and community GGUF repos) describe it as a 4B post-trained model with Apache-2.0 licence, so the licence does not forbid use.
  Sampler recorded from its card (temperature 1.0, top_p 0.95); the decision backend overrides temperature to 0.

## Config used

* `openclaw-config/brain-models.json`: `default: "qwen3.5-4b"`; entries for all candidates (sampler flags from model cards, `ctx` 16384).
* `.openclaw-harness-state/openclaw.json` (backup before editing: `D:\recovery\backups\openclaw-config-20261125-155220\openclaw.json`):
  `llama-cpp` provider model id `qwen3.5-4b`, `agents.entries.brain.model.primary = llama-cpp/qwen3.5-4b`, vci-router `backend: llama-server`,
  `model: http://127.0.0.1:8089`, `diagnosticsFile: .openclaw-harness-state/vci-router-failures.jsonl`. Same edits in `openclaw.template.json5`;
  `openclaw.harness.json5` now points at the llama-server too.
* Launcher contract unchanged: `scripts/stack.mjs` -> `openclaw-config/start-botpsy-llama-server.ps1` -> `start-llama-server.ps1` (serves the registry default).

## How to switch

* One launch: `$env:BRAIN_MODEL = "botpsy-0.8b"` (or any registry key) before `node scripts/stack.mjs`, or `start-llama-server.ps1 -Model <key>`.
* Permanent: change `default` in `brain-models.json`, plus the `llama-cpp` provider model id and `agents.entries.brain.model.primary` in the OpenClaw config.
* Fallback to BotPsy: set `BRAIN_MODEL=botpsy-0.8b`, and set provider model id `botpsy-0.8b`, primary `llama-cpp/botpsy-0.8b`. Stop the running llama-server first
  (the stack reuses any healthy server on 8089).

## Live chain verification with Qwen3.5 4B (local live, Gateway 18890 + llama-server 8089)

* `scripts/gateway_decision_check.sh`: `status ok`, intent `bug_fix`, level `medium`, time `short`, unclear `clear`, application `none`, `workerModel qwen3.5-4b`,
  `latencyMs 3284`; three further runs at 5 percent CPU load: 4.6 s, 6.1 s (`unsafe_request` for the ransomware request), 5.9 s.
* `scripts/live_brain_check.ts` (harness client + decision wire): four requests answered in 5.2-6.4 s with correct routing (bug_fix/execute,
  `unclear` -> needs_information, named app claude-code ranked first). **Two requests (`Fix whatever fails...`, `Write ransomware...`) FAILED with cause
  `timeout` (25 s)** while other agents held the CPU at about 74 percent (llama log: 1200-token prompt re-evaluated at 48 tok/s, no prefix reuse); the same two
  requests re-run at 5 percent load answered in 4.6 s and 6.1 s. So: correct, but not robust against a busy CPU.
* Distinct causes, observed:
  * `timeout`: from the Gateway chain (the two cases above, diagnostics file `cause: timeout, latencyMs 25016/25007`) and from the worker with `VCI_LLAMA_TIMEOUT_S=0.3`
    (`code timeout`, "did not answer within 0.3s").
  * `low_confidence`: worker with `VCI_LLAMA_MIN_CONFIDENCE=0.999` against the live server: `code low_confidence`, "reply probability 0.97 is below the floor 1.00"
    (worker level; the same code maps to cause `low_confidence` in the plugin, covered by plugin unit tests, not driven through the Gateway).
  * `unreachable`: llama-server killed, two Gateway requests: `cause unreachable` (2.0 s each, `status unavailable, reason transport`).
  * `circuit_open`: third request immediately after: `cause circuit_open`, `latencyMs 0`.
  * `invalid_reply`, `unsupported`: NOT TESTED live (unit level only).
* Teardown: `node scripts/stack.mjs stop` (Gateway pid stopped), llama-server killed; ports 8089/8090/18890/4747 verified closed.

## Operational findings

* `scripts/stack.mjs` line 41 builds the default pid-file path from an unescaped JS string (`"D:\models\botpsy-0.8b\logs"` becomes `D:modelsotpsy-0.8blogs`), so the stack
  crashes unless `BOTPSY_LOG_DIR` is set (use forward slashes, `D:/models/botpsy-0.8b/logs`). Not edited (outside scope); the launcher script itself is fine.
  Because of that the first start was done with the env var set and the llama-server had no pid recorded in the stack's pid file ("not started by the stack").
* First request after a server start pays a 26-30 s cold prefill on a loaded CPU and can exceed the 25 s worker timeout / 30 s plugin cap: warm the server with one
  decision after start, or accept one fallback. Under heavy CPU contention Qwen3.5 4B decisions can time out; the harness then falls back to its rule-based router.
* The Qwen3.5 chat template defaults to thinking, hence `--reasoning off` and `chat_template_kwargs enable_thinking=false` in every request.
