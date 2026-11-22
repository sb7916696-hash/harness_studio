# ROUTING_AND_FALLBACK_REPORT

Written 2026-11-16 from `docs/engineering/PART2_UNIVERSAL_ROUTER.md`, `docs/vci-brain/FINAL_TARGET_ARCHITECTURE.md` section 6,
`docs/vci-brain/HARNESS_OPENCLAW_ARCHITECTURE.md`, `docs/engineering/OPENCLAW_CLIENT.md` and `packages/server/src/router/`.
Nothing was run for this report.

## How a prompt is routed today (rule-based, the default)

`ModelRouter` (`router/models.ts`) rates the prompt (regex rules in `rate.ts`), ranks models with a hand-set fit table (tier of the model's
name, +20 for direct models, penalties for small models and recent use, +10 for the proved model), and takes steps in this order: direct
models the harness calls itself, then CLI agents in text-command mode, then a CLI agent doing the whole task with its own tools (last
resort). Each model is tried once per prompt. A model that fails before answering rests, and the next one takes the same step with the
whole conversation (handoff). Connection ladder: ACP, OpenCode server, MCP server, one-shot command, hidden terminal.

## Optional routing brain through OpenClaw

`packages/server/src/openclaw/` asks an OpenClaw Gateway decision provider (the `vci-router` plugin, worker backend `vci` = the trained
checkpoint) for task facts, then a deterministic policy decides. It never blocks a prompt: if off, slow, unauthorised, malformed or
unavailable, the rule-based ranking is used and a note is recorded.

## Recorded results and how they were obtained

| Result | How obtained |
|---|---|
| The TypeScript policy equals the Python oracle on the first 300 route rows of the test file (decision, ranking, reason, intent, level, time, needs: 300 of 300) | `openclaw-policy.test.ts` |
| Live: the harness client called a running OpenClaw Gateway (2026.11.3 built from source, isolated state dir, trained checkpoint in the worker) and got typed answers in 288 to 444 ms, turned into decisions | `scripts/live_brain_check.ts`, run 2026-11-16, as recorded in `HARNESS_OPENCLAW_ARCHITECTURE.md` |
| The first request after a start waits for the worker to load: 10 to 17 s for the trained model, about 190 s for the Qwen placeholder, so the first call can fall back to rules | same run |
| Fallback behaviour (always-busy models are not looped on; 3 busy models give 3 calls; context-limit rests nothing; per-model vs account limits) | `quota-routing.test.ts`, `router-session.test.ts` |
| Fallback from the OpenClaw brain (offline, fake gateway) | `openclaw-brain.test.ts` (25), `openclaw-client.test.ts` (8), `openclaw-provider.test.ts` (7) |

Counts are `it(` lines in those files.

## Not verified

- **Routing accuracy on a broad set is not measured.** No `ROUTING_ACCURACY.md` exists in `docs/vci-brain/` at the time of writing. The only accuracy
  numbers are the model's on synthetic held-out data (`VCI_BRAIN_FINAL_MODEL_REPORT.md`), and the model is not accepted.
- The 288 to 444 ms figure is a small live check, not a latency distribution.
- A Gateway restart under load, and the placeholder backend inside the plugin's 30 s cap, were not verified.
- The model's facts are not yet fed into the router's level choice in the default path; the OpenClaw brain is off by default.
- Five-level tiers from measured evidence are not built; tiers are catalog data.
- Whether routing with the brain produces better task outcomes than rules has not been measured.
