# Training compute estimate (VCI BRAIN, Phase 3)

Written 2026-11-12. Machine: Intel Core 5 210H (8 cores, 12 threads), 15.7 GB RAM, **no GPU**,
Windows 11, Python 3.14, CPU-only PyTorch 2.14, fp32. Decision taken by the user: **train small, on
this PC**. This document says what that costs. Reproduce the measurements with
`python -m vci_brain.scripts.benchmark_throughput` (raw results in
`vci_brain/benchmarks/throughput_cpu.json`).

## 1. Measured training speed (the real models, AdamW, batch 8 × 256 tokens)

| Preset | Parameters | Seconds/step | **Tokens/s** | Effective GFLOPS | Process memory |
|---|---|---|---|---|---|
| vci-xs | 6.3M | 0.685 | **2,989** | 113 | 0.69 GB |
| vci-s | 16.0M | 1.446 | **1,416** | 136 | 1.22 GB |
| vci-m | 41.5M | 3.264 | **627** | 156 | 1.42 GB |
| vci-l | 80.2M | 5.678 | **361** | 174 | 2.09 GB |

Caveats, stated plainly: each figure is **one run of 3 timed steps** after one warm-up step, so I have no
run-to-run variance and no data on sustained speed. A laptop CPU may slow down under hours of load.
"Effective GFLOPS" is 6 × parameters × tokens/s (the usual training approximation; it ignores attention
cost). fp32 matmul peaks at 272 GFLOPS here. bf16 was **not** measured on its own: a combined benchmark
that included it hung, so I treat reduced-precision training as unavailable until tested alone.

## 2. Time for a token budget at the measured speed

Training only. Evaluation, restarts and the machine being used for other work are not included.

| Preset | 20 tokens/param (Chinchilla reference) | 1B tokens | 200M tokens |
|---|---|---|---|
| vci-xs | 0.13B = 11.7 h | 3.9 days | 18.6 h |
| vci-s | 0.32B = **62.8 h (2.6 days)** | 8.2 days | 39.2 h |
| vci-m | 0.83B = **15.3 days** | 18.5 days | 3.7 days |
| vci-l | 1.60B = **51.5 days** | 32.1 days | 6.4 days |

The 20 tokens/param figure is the common reading of the Chinchilla paper, used only as a starting
reference. A narrow domain model may need fewer tokens, and small deployed models are often trained on
far more (see `RESEARCH_REVIEW.md`). The real budget will come from small experiments.

## 3. The prompt's three candidates: designed, counted, not trainable here

| Design | Parameters | Tokens at 20/param | Years at 174 GFLOPS (measured at 80M) | Years at the 272 GFLOPS peak | Memory floor (weights, gradients, Adam; no activations) |
|---|---|---|---|---|---|
| vci-350m-design | 349.2M | 7.0B | 2.7 | 1.7 | 5.6 GB |
| vci-600m-design | 592.5M | 11.9B | 7.7 | 4.9 | 9.5 GB |
| vci-900m-design | 942.3M | 18.8B | 19.4 | 12.4 | 15.1 GB: does not fit in 15.7 GB |

Speed was measured only up to 80M parameters; larger models may run closer to the peak, so the range is
shown. Even the best case is years. These designs exist as configs (`vci_brain/config`), their parameter
counts are exact, and they would only be trained if a GPU is approved and quoted (not requested).

## 4. Memory, storage and inference

| Preset | fp32 weights | fp16 | int8 | Resumable checkpoint (weights + Adam) | KV cache per token (fp16) | KV cache at 512 tokens |
|---|---|---|---|---|---|---|
| vci-xs | 25 MB | 13 MB | 6 MB | 76 MB | 3,072 B | 1.6 MB |
| vci-s | 64 MB | 32 MB | 16 MB | 192 MB | 8,192 B | 4.2 MB |
| vci-m | 166 MB | 83 MB | 42 MB | 498 MB | 7,168 B | 3.7 MB |
| vci-l | 321 MB | 160 MB | 80 MB | 963 MB | 15,360 B | 7.9 MB |

- Training memory is about 16 bytes per parameter (4 weights, 4 gradients, 8 Adam) plus activations;
  measured process memory above is 0.7 to 2.1 GB, far under the 15.7 GB available.
- Tokenised data takes 2 bytes per token (vocabulary under 65,536): **1B tokens = 2 GB**. Free disk is
  117 GB; a checkpoint every few thousand steps for a 41.5M model costs about 0.5 GB each.
- Inference is cheap by comparison: the largest trainable model is 160 MB in fp16 with an 8 MB cache for a
  512-token request. Inference speed has **not** been measured yet.

## 5. What this means for the plan

1. **Ablations must be small.** At vci-xs, 10M tokens take 0.93 h. The experiment list in
   `RESEARCH_REVIEW.md` §4 (a 3-seed baseline plus about 16 variants) is about **18 hours** of CPU at that
   budget. 10M tokens is only 1.6 tokens per parameter, so these ablations compare early learning speed
   and must be confirmed on the target size; I will say so wherever I report them.
2. **The first full target is vci-s** (2.6 days at 20 tokens/param); **vci-m** is the comparison
   (15.3 days) and is trained only if vci-s misses a critical acceptance target. **vci-l** (51.5 days) is a
   last resort.
3. **The binding constraint is data, not just compute.** vci-m at 20 tokens/param needs 0.83B tokens. The
   VCI-specific data can be generated programmatically, but 0.8B tokens of it would be extremely repetitive;
   the general-language portion needs real licensed text (see Phase 4).
4. **No result is claimed yet.** Nothing has been trained; the only training run so far is a unit test that
   memorises one small batch.
