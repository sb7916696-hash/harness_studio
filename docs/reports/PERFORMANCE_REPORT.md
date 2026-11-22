# PERFORMANCE_REPORT

Written 2026-11-16. Every number is copied from a recorded file; nothing was measured for this report.

| Measurement | Value | Source and method |
|---|---|---|
| CPU training throughput, vci-s | 1,416 tokens/s (about 1,300 to 1,800 in real runs, 6 to 8 threads) | `vci_brain/benchmarks/throughput_cpu.json`: 3 steps, sequence 256, batch 8, float32, PyTorch CPU, this PC |
| Same file, vci-m (41.5M parameters), vci-l | 627 and 361 tokens/s | same 3-step micro-benchmark. No vci-m or vci-l has been trained; time-to-train is an estimate in `TRAINING_COMPUTE_ESTIMATE.md` |
| GPU pretraining, vci-s, run C | about 46,000 tokens/s; 41 min pretraining, 18 min control training | Kaggle T4, `TRAINING_RESULTS.md` |
| Routing decision through OpenClaw with the trained checkpoint | 288 to 444 ms | live check 2026-11-16, harness client to a local Gateway, a small number of calls (`HARNESS_OPENCLAW_ARCHITECTURE.md`) |
| First routing call after a Gateway start | 10 to 17 s (trained model), about 190 s (Qwen placeholder) | same live run; the first call may fall back to rules |
| Placeholder Qwen2.5-0.5B on CPU | p50 7.4 s, p95 12 s per route request; peak RAM 2.5 GB | `vci_brain/benchmarks/placeholder_smoke.md`, 30 route examples, other processes running |
| CLI agent discovery | about 4 s with cache, about 17 s cold | `PART2_UNIVERSAL_ROUTER.md`, run on 2026-11-09 |

## Not verified or not measured

- No latency distribution (p50, p95) for the trained model under the real worker; the 288 to 444 ms figure is a small live sample.
- Peak RAM and disk size of the trained vci worker are not recorded (only estimates exist in `TRAINING_COMPUTE_ESTIMATE.md`).
- vci-m speed is an estimate and nothing has been trained at that size.
- No end-to-end task time (request to verified result) and no comparison of routed against unrouted tasks.
- No benchmark of the harness itself (tool-call overhead, compaction cost, startup time) is recorded in this repo.
- Application benchmarking (speed and reliability of each coding app) is being built by other agents and has no results yet.
- The performance dashboard in the master prompt is not built, and the UI is being rebuilt.
