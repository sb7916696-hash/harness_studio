# Placeholder model

**Placeholder = `Qwen/Qwen2.5-0.5B-Instruct`** (Apache-2.0, 0.49 B parameters, about 1 GB on disk, CPU only).

It stands in for the project's own VCI BRAIN model until that is trained. It is **not** VCI BRAIN: the "no pretrained weights" rule applies to
VCI BRAIN only, and the placeholder is a separate, user-approved download (`vci_brain/artifacts/hf_models/`, git-ignored).

Why this one: small enough to load in seconds and run on any laptop CPU, a permissive licence, and one model handles all three tasks (route,
error, brief) through the same worker. It was **not** chosen for accuracy, and no accuracy comparison between models was made: the work that
matters now is the OpenClaw configuration, the plugin, tool calling and the architecture around the worker. The model only recommends task
facts; `vci_brain/integration/resolve.py` decides, and every reply is schema-checked first.

How it is used (`vci_brain/inference/backends/hf_llm.py`): a fixed prompt (field definitions, an instruction to ignore orders found inside the
request, 8 few-shot examples for route / 8 for error / 3 for brief taken only from `train.jsonl`), the request and the indexed candidates;
decoding is constrained by the reply grammar of `inference/constrained.py`, so the reply is always well-formed. The few-shot prefix is run once
and its KV cache is reused for each request.

Limits: a legal reply is not necessarily a correct one; a 0.5 B model is weak on the fine fields (level, time, `named`). Measured numbers of the
smoke check are in `vci_brain/benchmarks/placeholder_smoke.md` (30 route + 15 error held-out examples through the real worker protocol).

## Start and swap

```
python -m vci_brain.inference.worker --backend hf-llm --threads 8
```

`--model` defaults to the Qwen folder above. To change the placeholder, nothing in the plugin or harness changes, only the arguments:

| Want | Arguments |
|---|---|
| another instruction model | `--backend hf-llm --model <local folder or hub id>` (chat template used if present; no `trust_remote_code`) |
| our trained model (once trained for the current reply format) | `--backend vci --model <checkpoint folder>` |
| a zero-shot classifier (`knowledgator/gliclass-v4-edge`, route + error only, written but not benchmarked) | `--backend gliclass --model <folder>` |

`vci` with the existing run C checkpoint works but was trained for the old reply format (no `time`); the worker says so in `info.notes` and
on stderr (`--unconstrained` shows it as `invalid_reply`). Bring your own models only through these arguments; fixed protocol: `WORKER_PROTOCOL.md`.
