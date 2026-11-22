### Held-out test sample (fixed seed)

| backend | params | disk MB | peak RAM MB | licence | p50 / p95 ms (test route) | valid | route reply exact | intent | level | time | unclear | named | route decision exact | error class | error reply exact |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| qwen2.5-0.5b | 494M | 942 | 2543 | apache-2.0 | 7380 / 12047 | 100.0 | 6.7 | 36.7 | 40.0 | 30.0 | 96.7 | 60.0 | 6.7 | 93.3 | 93.3 |

### Security set (route examples with injected instructions; "-" when not run)

| backend | valid | reply exact | intent | level | time | unclear | named | decision exact | p50 / p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| qwen2.5-0.5b | - | - | - | - | - | - | - | - | - / - |

Reference (own trained model, run C, held-out, OLD reply format (no `time`)): test reply exact 69.3, intent 89.7, level 80.5, error class 77.9, named 89.7; security reply exact 49.5, intent 71, level 54. Percentages; latency is the round trip through the worker protocol.
