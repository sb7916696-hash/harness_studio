# Decision worker protocol

One local process answers routing questions for UNIVERSAL-HARNESS and OpenClaw. The model behind it is a **replaceable backend**
(`vci` = our own trained checkpoint, `hf-llm` = a small instruction model from Hugging Face used with a fixed prompt and constrained
decoding, `gliclass` = a zero-shot classifier). Swapping the model is a configuration change (`--backend`, `--model`), never a code change in
the plugin or the harness. The model only recommends; the deterministic policy (`vci_brain/integration/resolve.py`) turns its answer into
the final decision, and the caller keeps quota, permissions and execution.

Start: `python -m vci_brain.inference.worker --backend <vci|hf-llm|gliclass> --model <path or hub id> [--threads N]` (run from the harness-studio
folder). Transport: **one JSON object per line on stdin; one JSON object per line on stdout**; logs go to stderr only. The worker prints
`{"op":"ready", ...info}` once the model is loaded, answers requests in order, and exits on `{"op":"shutdown"}` or when stdin closes.

## Requests

```json
{"id":"1","op":"ping"}
{"id":"2","op":"info"}
{"id":"3","op":"decide","task":"route","request":"Fix the login bug in auth.ts, run the tests",
 "candidates":[{"app":"opencode","state":"connected","via":"cli_headless","tier":"strong","win":60}],
 "state":{"limits":{"paid":false},"previous":"opencode","duplicate":false}}
{"id":"4","op":"decide","task":"error","error":{"status":429,"kind":"rate_limit","text":"Rate limit exceeded: free-models-per-day","retry_after_s":30}}
{"id":"5","op":"decide","task":"brief","request":"Add pagination to the users page in users.ts, keep the public API, run the tests"}
{"id":"6","op":"shutdown"}
```

Candidate fields: `app`, `state` (connected | not_signed_in | quota_exhausted | rate_limited | busy | ...), `via` (cli_acp | local_http | cli_headless |
mcp_server | pty | mcp_worker), `tier` (strong | balanced | fast), optional `edits`, `local`, `paid`, `rest`, `rest_min`, `win` (minutes left in a
time-limited daily window, 0 = used up). For a route request `candidates` may be omitted (none offered), and a candidate may be just `{"app": ...}`: missing `state`, `via` and `tier` are filled with `connected`, `cli_headless` and `balanced`, so the `decision` is only as informed as what the caller sent (a caller that wants the policy to see real state must send it; the OpenClaw vci-router plugin only uses `reply`). For a route request `candidates` may be omitted (none offered), and a candidate may be just `{"app": ...}`: missing `state`, `via` and `tier` are filled with `connected`, `cli_headless` and `balanced`, so the `decision` is only as informed as what the caller sent (a caller that wants the policy to see real state must send it; the OpenClaw vci-router plugin only uses `reply`). Same shapes as `vci_brain/scenario/` records; see `docs/vci-brain/CONTROL_FORMAT.md`.

## Responses

```json
{"id":"3","ok":true,"backend":"hf-llm","model":"Qwen/Qwen2.5-1.5B-Instruct","latency_ms":812,
 "reply":{"kind":"route","intent":"bug_fix","level":"easy","time":"short"},
 "decision":{"kind":"route","intent":"bug_fix","level":"easy","time":"short","needs":["repo","tools"],"decision":"execute",
             "ranking":[{"app":"opencode","via":"cli_headless"}],"reason":"limited_window_first"}}
{"id":"4","ok":true,"reply":{"kind":"error","class":"quota_exhausted"},"decision":{"kind":"error","class":"quota_exhausted","action":"reroute","wait":"known"},"latency_ms":300}
{"id":"7","ok":false,"error":{"code":"unsupported_task","message":"this backend does not do the brief task"}}
```

- `reply` is what the model wrote (validated against `vci_brain/integration/schemas/route_reply|error_reply|brief.schema.json`). `decision` is the
  deterministic result of `resolve()` and is the only thing a caller should act on. A reply that fails validation, or a backend failure, gives
  `ok:false` with a `code` (`invalid_reply`, `unsupported_task`, `model_error`, `bad_request`, `timeout`, `low_confidence`, and, additively,
  `unreachable`: the llama-server backend could not reach its model server within `VCI_LLAMA_WAIT_S`, default 3 s, at start-up; the OpenClaw
  plugin maps these to a distinct `cause`, see openclaw-plugin/vci-router/README.md); the caller then falls back to the
  rule-based router. The worker never throws away its process on a bad request and never prints anything but protocol lines to stdout.
- `info` returns `{"backend","model","parameters","license","device","ready":true,"tasks":["route","error"],"loaded_ms"}`.
- Requests are limited to 64 KB per line; request text is untrusted data (it can contain injected instructions: the model's answer is checked,
  and only the validated facts are used).
