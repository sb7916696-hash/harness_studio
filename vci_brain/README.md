# vci_brain

VCI BRAIN (Universal Control Intelligence): a small decoder-only language model, trained from random
initialisation, that will recommend control decisions for UNIVERSAL-HARNESS. **No pretrained weights are
used anywhere here**, and nothing in this package downloads a model.

Status (2026-11-12): the architecture, configuration system and tests exist. **No model has been trained.**
See `docs/vci-brain/` for the audit, research review, sizing and plan.

```
vci_brain/
  config/model_config.py    one dataclass describes a whole model; presets are sizing sketches
  model/                    normalization, embeddings (RoPE), attention (GQA + KV cache), feed_forward,
                            transformer, serialization (safetensors checkpoints)
  scripts/                  benchmark_throughput.py (measured CPU speed)
  benchmarks/               raw measured results
  tests/unit/               architecture tests
```

Run from the repository root (`harness-studio/`):

```bash
python -m pytest vci_brain/tests -q
python -m vci_brain.scripts.benchmark_throughput vci-xs vci-s --out vci_brain/benchmarks/throughput_cpu.json
```

Needs Python with `torch`, `safetensors`, `pytest` (all present on the development machine; versions are
recorded in each checkpoint's `metadata.json`).

Not here yet: tokenizer, data pipeline, training loop, evaluation, constrained decoding, inference service.
They are Phases 4 to 10 of `docs/vci-brain/VCI_BRAIN_INTEGRATION_PLAN.md`.
