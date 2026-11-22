# OpenClaw plugin setup (vci-router)

The OpenClaw plugin `vci-router` (in the OpenClaw checkout: `extensions/vci-router`) connects the routing
model to OpenClaw. It is a **decision provider**: OpenClaw and the harness ask typed choice questions about
a user's coding request and get typed choice answers. The model only recommends facts (intent, level, time,
ambiguity, named application, provider-error class). It does not chat, write code or call tools, and the
deterministic policy (`vci_brain/integration/resolve.py`) still makes the final decision.

The plugin talks to the worker described in `WORKER_PROTOCOL.md` and nothing else. It does not know which
model is behind it.

## 1. Enable it in OpenClaw

Add this to the OpenClaw configuration (JSON5), then restart or reload the gateway:

```json5
{
  plugins: {
    entries: {
      "vci-router": {
        enabled: true,
        config: {
          python: "python", // or the full path of a virtualenv python
          cwd: "C:/REA-ClaudeCode/harness-studio", // the harness folder (contains vci_brain)
          backend: "hf-llm", // vci | hf-llm | gliclass (passed to --backend)
          model: "Qwen/Qwen2.5-1.5B-Instruct", // local path or hub id (passed to --model)
          threads: 4, // optional (--threads)
          startupTimeoutMs: 120000,
          requestTimeoutMs: 20000,
        },
      },
    },
  },
  agents: { defaults: { decisionModel: "vci-router/routing-facts" } },
}
```

`cwd`, `backend` and `model` are required. Until all three are set the provider answers "unavailable" and the
caller falls back to its rule-based routing. The plugin is not started at gateway startup: the worker process
is spawned by the first request and stays warm until the plugin is reloaded or stopped.

The plugin runs exactly this command (from `cwd`):

```
python -m vci_brain.inference.worker --backend <backend> --model <model> [--threads N]
```

## 2. Point it at a model

Only `backend` and `model` change:

| Model                         | backend   | model                                |
| ----------------------------- | --------- | ------------------------------------ |
| Placeholder small HF model    | `hf-llm`  | `Qwen/Qwen2.5-1.5B-Instruct`         |
| Zero-shot classifier          | `gliclass`| its hub id or local folder           |
| Our own trained checkpoint    | `vci`     | path to the checkpoint folder        |

## 3. Swap the placeholder for our own model later

1. Train and export the checkpoint in the form the `vci` backend loads.
2. Change `backend` to `vci` and `model` to the checkpoint path.
3. Reload the plugin (restart the gateway). The old worker process is killed and a new one starts with the next
   request.

No plugin or harness code changes. If the new backend needs a new worker task or reply field, the worker
protocol changes first (`WORKER_PROTOCOL.md`); the plugin accepts only the documented vocabulary and returns
"unavailable" for anything else.

## 4. How the harness uses it

Questions are sent as OpenClaw decision questions (all `choice`; the request text is the `text` state; label
sets are fixed, see the plugin README). The mapping to the worker:

| OpenClaw question ids                                  | Worker request                                        |
| ------------------------------------------------------ | ----------------------------------------------------- |
| any of `intent`, `level`, `time`, `unclear`, `application` | one `{"op":"decide","task":"route",...}` call      |
| `error_class`                                          | one `{"op":"decide","task":"error",...}` call         |

- `application` choices are the offered application names (1 to 8) plus `none`; they are sent as `candidates`
  (`[{"app": "<name>"}]`, no other candidate fields) and the worker's `named` index is mapped back to the name
  (`absent` becomes `none`).
- `unclear` answers `clear` when the worker reply has no `unclear` field.
- The plugin returns only the worker's `reply` (validated against the fixed vocabulary), never `decision`; the
  harness runs its own `resolve()` on those facts.
- Result `metadata` has the worker's `backend`, `model` and `latency_ms`.

## 5. Failure behavior

The plugin returns `unavailable` (the harness uses its rule-based routing) for: missing python or `cwd`, worker
exit or no `ready` line within `startupTimeoutMs`, a request slower than `requestTimeoutMs` (the worker is
killed and restarted on the next request), non-JSON or mismatched stdout lines, `ok:false`, a reply outside the
vocabulary, unsupported questions, or a request line over 64 KB. A crash during a request restarts the worker
once and retries. Cancellation by the caller is passed on, not turned into a fallback. The plugin never invents
an answer.

## 6. Limits

- One request at a time per worker, queue of 4; the host allows at most 4 concurrent decision calls and a
  30 s deadline.
- No probabilities or confidence: the worker returns labels only.
- A batch is either route facts or an error class, not both.
- Request text is untrusted. The plugin never logs it; worker stderr goes to the plugin debug log, so the worker
  must not print requests to stderr.
- The worker gets a reduced environment (PATH, Hugging Face, Python, CUDA and thread variables only).
- Candidates carry only `app`. If the worker needs more candidate fields (`state`, `via`, `tier`, `win`) to
  name an application well, that is a protocol extension to agree on with the plugin.
- Verified against a fake worker only. A real worker run is not part of the plugin tests.
