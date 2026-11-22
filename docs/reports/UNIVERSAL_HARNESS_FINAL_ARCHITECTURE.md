# UNIVERSAL_HARNESS_FINAL_ARCHITECTURE

Written 2026-11-16 from repository docs and code only. Nothing was run to produce this report.
Sources: `docs/vci-brain/FINAL_TARGET_ARCHITECTURE.md`, `docs/vci-brain/HARNESS_OPENCLAW_ARCHITECTURE.md`,
`docs/engineering/PART1_HARNESS.md`, `docs/engineering/PART2_UNIVERSAL_ROUTER.md`, `docs/engineering/OPENCLAW_CLIENT.md`.

## The architecture in one picture

```
user -> UNIVERSAL-HARNESS (UI, workspace, permissions, verification; final authority over files and results)
          |
          +-- Router (packages/server/src/router): connection ladder, availability states, quota, handoff
          |      +-- recommendation-only facts from the routing brain (intent, level, time, unclear, named application)
          |      +-- deterministic policy: eligibility, ranking, decision (vci_brain/integration/resolve.py,
          |          ported to TypeScript in packages/server/src/openclaw/policy.ts)
          +-- ACP and the other transports (acp.ts, router/acp-brain.ts, router/connect.ts) -> external coding apps
          +-- OpenClaw Gateway client (packages/server/src/openclaw): routing brain, off by default
          +-- Browser (packages/server/src/browser): omnibox, element selection with redaction
```

Rules the code and docs state and the tests check where noted:

- The model recommends; deterministic code decides; the harness executes, writes files and reports.
- A routing-brain reply is schema-validated and may only name offered candidates. If it is absent, slow, malformed or rejected, the
  rule-based router is used (`openclaw-brain.test.ts`, 25 tests).
- The OpenClaw client is off by default, loopback-only by default, and the token lives in the vault, not in a settings file.
- OpenClaw is used for routing decisions only. The harness does not use it to generate answers; OpenClaw's own ACP bridge was rejected
  because it does not support client file or terminal methods, so the harness could not own tool calls.

## What exists, per component

| Component | State | Evidence |
|---|---|---|
| Agent loop, tools, permissions, UI (older work) | Working | Recorded server suite 44 files / 460 tests passed |
| Universal Router with the connection ladder | Working | `PART2_UNIVERSAL_ROUTER.md`, `PROJECT_STATUS.md` (2026-11-09 live results) |
| OpenClaw Gateway client and policy port | Built and tested offline; routing path verified live once | see `ROUTING_AND_FALLBACK_REPORT.md` |
| VCI BRAIN model | Trained, **not accepted** by its gate | see `VCI_BRAIN_FINAL_MODEL_REPORT.md` |
| Outcome ledger and reliability tie-break | Built (`packages/server/src/outcomes`, `outcomes.test.ts`, 13 tests) | not shown in the UI |
| Browser omnibox and selection redaction | Done, unit tested | see `BROWSER_INTEGRATION_REPORT.md` |

## Not verified or not built

- Python suite 175 passed and server suite 460 passed are recorded results from earlier runs; they were not re-run for this report.
- The end-to-end path (user request -> routing brain -> chosen application -> verified result) has no automated end-to-end test.
- Benchmark scraping and application benchmarking are being built by other agents at the time of writing; nothing of them is described here as done.
- The UI is being rebuilt; the architecture above says nothing about the new UI.
- The VCI model is behind a gate that it has not passed; the rule-based router is the default decision maker.
