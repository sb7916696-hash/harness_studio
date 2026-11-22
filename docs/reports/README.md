# Final reports (index)

Written 2026-11-16. Each report is built from repository facts only (docs, code, tests, recorded results) and says how each result was
obtained and what is not verified. Nothing was re-run for them. Recorded results used: Python suite 175 passed; server suite 44 files /
460 tests passed; run C gate result (`docs/vci-brain/TRAINING_RESULTS.md`, `vci_brain/artifacts/models/registry.json`); live OpenClaw
routing check 288 to 444 ms with the trained checkpoint.

## Where the list comes from

**The user's own wording.** PART 25 (FINAL DELIVERABLES) of the master prompt the user pasted into the session transcript
(`bfb95635-262a-47fa-9c28-55b0b5559189.jsonl`, the user message at line 294) says: "Create these final reports:" followed by the eleven
file names below, exactly as spelled here. The file names are the user's. Nothing in the list is inferred.

**My inference.** The one-line scope of each report (the "Covers" column) is my reading of the file name, using the master prompt's
phase names and the repo's docs. The user gave names, not outlines. Earlier in the session the assistant had declined to write these
reports (`docs/vci-brain/FINAL_TARGET_ARCHITECTURE.md`, phase 17: "not written because most of the work they report on has not been done").
These reports now exist but are honest status reports, not claims of completion.

| Report | Covers (inference) |
|---|---|
| [UNIVERSAL_HARNESS_FINAL_ARCHITECTURE.md](UNIVERSAL_HARNESS_FINAL_ARCHITECTURE.md) | Component layout, authority rules, what exists |
| [VCI_BRAIN_FINAL_MODEL_REPORT.md](VCI_BRAIN_FINAL_MODEL_REPORT.md) | The trained model, four gate rejections, run C numbers |
| [AI_APPLICATION_DISCOVERY_REPORT.md](AI_APPLICATION_DISCOVERY_REPORT.md) | Finding and connecting CLI agents, apps, local models |
| [MODEL_BENCHMARK_REPORT.md](MODEL_BENCHMARK_REPORT.md) | Benchmark status: spec only, no database yet |
| [ROUTING_AND_FALLBACK_REPORT.md](ROUTING_AND_FALLBACK_REPORT.md) | Router, OpenClaw brain, fallback; live latency |
| [QUOTA_MANAGEMENT_REPORT.md](QUOTA_MANAGEMENT_REPORT.md) | Availability states, reset times, caps, windows |
| [BROWSER_INTEGRATION_REPORT.md](BROWSER_INTEGRATION_REPORT.md) | Omnibox, DuckDuckGo, selection redaction |
| [ACP_REGRESSION_REPORT.md](ACP_REGRESSION_REPORT.md) | What changed in ACP code since the audit |
| [SECURITY_AUDIT.md](SECURITY_AUDIT.md) | Controls and their tests; injection weakness |
| [PERFORMANCE_REPORT.md](PERFORMANCE_REPORT.md) | Recorded speeds and what is unmeasured |
| [FINAL_ACCEPTANCE_REPORT.md](FINAL_ACCEPTANCE_REPORT.md) | The 24 deliverables with status |

## Open items that apply to all reports

Kaggle round not yet run and evaluated by the user beyond run C; gliclass backend never run; vci-m speed is an estimate; routing accuracy on a
broad set is not measured (`docs/vci-brain/ROUTING_ACCURACY.md` did not exist when these were written, so this was re-checked at the end);
benchmark scraping and application benchmarking are being built by other agents; the UI is being rebuilt. Reports that mention those areas
must be refreshed when they land.

## Changes after these reports were written (2026-11-16)

The reports were written before the work below landed, so these statements in them are out of date:

- **Routing accuracy is now measured** on 760 held-out synthetic requests with the legacy run C checkpoint: see `../vci-brain/ROUTING_ACCURACY.md`
  (intent 0.846, level 0.753, exact match on all five fields 0.643; plain testing requests are sometimes read as refusals). Affects
  `ROUTING_AND_FALLBACK_REPORT.md` and `VCI_BRAIN_FINAL_MODEL_REPORT.md`.
- **Benchmark data and application benchmarking exist** (`packages/server/src/benchmarks`): one verified public source (the LMArena text
  leaderboard through Hugging Face), name matching that never guesses below a confidence threshold, and a dry-run-first runner. The
  public source's data endpoint timed out on the last live attempt, so a successful live refresh is not yet confirmed. Affects
  `MODEL_BENCHMARK_REPORT.md`.
- **Five-level model classification** (LOW, MEDIUM, HIGH, MAX, EXTRA) is built (`router/levels.ts`, `docs/engineering/MODEL_TIERS.md`) and
  mapped down to the three tiers the routing model sees. Its score thresholds are uncalibrated placeholders, and router ranking does not
  use the levels yet.
- **OpenClaw routing was run end to end** on a live Gateway with the trained checkpoint (see `../vci-brain/HARNESS_OPENCLAW_ARCHITECTURE.md`).
  OpenClaw is used for routing only; there is no chat model.
- **Hidden-terminal safety fix:** the connection ladder no longer sends an agent whose normal ways failed to a hidden terminal, and the
  terminal driver now sends nothing unless the screen is clearly waiting at an input prompt. This closes the "an agent opened
  openrouter.ai in the user's browser" problem. Affects `BROWSER_INTEGRATION_REPORT.md` and `SECURITY_AUDIT.md`.
- **The routing settings screen was rebuilt** (Settings → Routing: Live, Apps, Models, Inventory, Brain, Outcomes, Benchmarks). Affects
  `FINAL_ACCEPTANCE_REPORT.md`, whose verdict (not accepted as a finished system) still stands: no Kaggle round has been evaluated and the
  trained model has not passed its gate.

### Later the same day: scan, benchmarks, false refusals

- **System scan checked on a real machine** (`scripts/scan_check.ts`): 29 entries, 16 coding agents, 7 models. It exposed and fixed: agents that
  start slowly (Aider, Hermes, Cline need 5 to 14 s for `--version`) being reported empty, wrong effort levels read from the usage summary,
  Cline's npm shim not being understood, and OpenCode Desktop being reported as Visual Studio Code. All 16 agents now report a version.
  Affects `AI_APPLICATION_DISCOVERY_REPORT.md`.
- **Benchmark sources:** five, each independent (LMArena through Hugging Face, Aider polyglot, SWE-bench Verified, Epoch ECI, LiveBench). Live
  on 2026-11-16: four answered, LMArena returned HTTP 500 and 502. Affects `MODEL_BENCHMARK_REPORT.md`.
- **Application benchmarking was run for real** on three agents with three tiny read-only prompts each: Codex gave one correct answer and two
  timeouts, OpenCode timed out on all three (reproduced by hand without this code), Claude Code is not logged in here. A not-signed-in reply is
  now recorded as an auth problem, not bad output.
- **False refusals:** the cause is in the training data (two testing templates held out of training; refusal words never appear in a benign
  request). A guard in the harness overrides a model refusal that has no matching cue in the request: benign requests refused fell from 31 of
  666 to 4 on the held-out set, with no true refusal lost. A corrected dataset and Kaggle bundle are in `kaggle/v5/` (the earlier files are
  untouched); a model trained on it has not been measured. Affects `VCI_BRAIN_FINAL_MODEL_REPORT.md` and `ROUTING_AND_FALLBACK_REPORT.md`.
