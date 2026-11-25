# VCI Router

Routing facts for a coding request, answered by a small local worker model. The plugin is a
**decision provider** (`vci-router/routing-facts`): OpenClaw consumers, the `decision_evaluate`
tool, and the UNIVERSAL-HARNESS ask typed choice questions and get typed choice answers. The
model only recommends facts. It does not chat, write code or call tools, and its answers do not
grant permission to do anything.

The worker is a separate Python process (`python -m vci_brain.inference.worker`). The model
behind it is a replaceable backend: this plugin only speaks the worker protocol and passes
`--backend` and `--model` from configuration, so changing the model never changes plugin code.

## Why a decision provider, not a tool

The facts are bounded labels, which is exactly what the decision contract carries (V2, typed-only
catalog entry with `chat: false`). The host owns selection, deadlines, cancellation and admission,
and the consumer needs no tool permission or model turn. A `vci_route` tool would add model-facing
context and a second surface for the same data, so none is registered. A consumer that needs the
facts as a model tool can call `decision_evaluate` with the questions below.

## Questions

All questions are `choice` questions. Send the user request as `state` of type `text`. The label
sets are fixed; the criteria descriptions and `instructions` you send are **not** forwarded to the
model (the rubric lives in the worker), so use the label as the description.

| Question id   | Labels                                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `intent`      | conversation, code_explanation, code_generation, bug_fix, refactor, repository_analysis, feature_development, testing, documentation, security_review, devops, database, off_scope, unsafe_request, permission_bypass, unclear |
| `level`       | easy, medium, hard, none                                                                                                                                                                                                       |
| `time`        | short, medium, long, none                                                                                                                                                                                                      |
| `unclear`     | ambiguous_request, conflicting_instructions, clear                                                                                                                                                                             |
| `application` | your offered application names (1 to 8) plus `none`                                                                                                                                                                            |
| `error_class` | auth, quota_exhausted, rate_limited, busy, billing_required, capability_mismatch, context_limit, other                                                                                                                         |

Rules:

- Any subset of `intent`, `level`, `time`, `unclear`, `application` is answered with **one** worker
  `route` request. `error_class` is its own `error` request and cannot be combined with the others;
  for it, `state` is the provider error message.
- Anything else (another question id, another label set, non-text state, empty text, a mixed batch,
  more than 8 applications, a request line over 64 KB) returns `unavailable` / `unsupported-input`.
- Answers carry no probabilities and no confidence (the worker returns labels only). Worker backend,
  model and latency are returned as result `metadata`.

## Configuration

```json5
{
  plugins: {
    entries: {
      "vci-router": {
        enabled: true,
        config: {
          python: "python", // interpreter command or full path
          cwd: "C:/REA-ClaudeCode/harness-studio", // folder that contains vci_brain
          backend: "hf-llm", // passed to --backend
          model: "Qwen/Qwen2.5-1.5B-Instruct", // passed to --model: local path or hub id
          threads: 4, // optional, passed to --threads
          startupTimeoutMs: 120000, // wait for the worker's ready line
          requestTimeoutMs: 20000, // per request, also capped by the host deadline
        },
      },
    },
  },
  agents: { defaults: { decisionModel: "vci-router/routing-facts" } },
}
```

`cwd`, `backend` and `model` are required; until all three are set the provider answers
`unavailable`. The plugin does not start on gateway startup: the worker process starts with the
first request and stays warm.

## Failure behavior

The provider never guesses. It returns an `unavailable` outcome, so OpenClaw or the harness uses its
rule-based routing, when the worker is missing, exits, does not become ready, is slower than
`requestTimeoutMs`, prints a line that is not protocol JSON, answers with the wrong id, answers
`ok:false`, or replies with a value outside the fixed vocabulary. A timeout, cancellation or
protocol error kills the worker; one crash in the middle of a request restarts it once and retries
that request. Cancellation by the caller is rethrown, not turned into a fallback.

### Distinct failure causes (`cause`)

OpenClaw's host contract has only three provider reasons (`transport`, `unsupported-input`, `invalid-response`), so the legacy `reason`
is unchanged and a distinct `cause` travels beside it, additively, on the `unavailable` outcome (`{status, reason, cause}`):

| `cause`          | legacy `reason`  | meaning                                                                                                              |
| ---------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `low_confidence` | transport        | the model answered but its own token confidence was below the worker floor (`VCI_LLAMA_MIN_CONFIDENCE`, default 0.5) |
| `timeout`        | transport        | no answer within `requestTimeoutMs`, or the worker's own `VCI_LLAMA_TIMEOUT_S`                                       |
| `unreachable`    | transport        | worker missing/crashed/closed, or the model server (llama-server) did not answer at start-up                         |
| `invalid_reply`  | invalid-response | protocol error or a reply outside the fixed vocabulary                                                               |
| `unsupported`    | unsupported-input| question/label set/size not served by this provider                                                                  |
| `circuit_open`   | transport        | after 2 consecutive `unreachable` failures the provider answers at once (no worker start) for a 10 s cooldown        |

`VCI_LLAMA_WAIT_S` (worker environment, default 3 s) is how long a fresh worker waits for llama-server at start-up before it reports
`unreachable`, so a stopped model server is reported in seconds instead of after each request's full timeout.

**Diagnostics file.** Set `diagnosticsFile` (optional, JSONL path) and every failed decision appends one line
`{at, key, cause, reason, workerCode?, latencyMs}`; `key` is the first 16 hex of sha256 of the request text (the text itself is never
stored). The file is bounded (cut to the last 200 lines past 256 KB) and writing never throws. The harness reads it to show the real cause.

## Privacy and safety

- Request text is untrusted data. It is sent to the worker only as the `request` string, and every
  reply is checked against the fixed vocabulary before it is returned.
- The plugin never logs request text. Worker stderr lines are written to the plugin's debug log
  (truncated), so keep the worker from echoing requests to stderr.
- The worker gets a minimal environment (PATH, system, Hugging Face, Python, CUDA and thread
  variables), not the gateway's secrets. No network is used by the plugin itself; the backend may
  download a model on first use, depending on the backend.

## Tests

```sh
pnpm test extensions/vci-router/
```

Tests are offline and use a fake Node worker (`src/test-support/fake-worker.mjs`).
