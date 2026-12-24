# Model benchmark intelligence (Phase 7)

Date: 2026-11-23. Code: `packages/server/src/benchmarks/**` (`records.ts`, `sources.ts`, `store.ts`, `internal-suite.ts`, `internal.ts`, `routes.ts`),
`router/levels.ts`, `outcomes/reliability.ts`. Tests: `tests/benchmarks-records.test.ts`, `tests/benchmarks-internal.test.ts`.
Scripts: `scripts/bench_refresh_check.ts`, `scripts/calibrate_levels.ts`, `scripts/bench_app_check.ts`.

This is a refinement of the existing modules, not a rebuild: the cache, matcher, outcome ledger, reliability index and level table are the
ones that were already there. Scoring reads the cache only; nothing fetches per prompt. Refresh runs through the existing hooks
(`POST /api/benchmarks/refresh`, and the autopilot's scheduled `benchmarks.refresh` in `autopilot/run.ts`, which now picks up every source
in `SOURCES` with no change to autopilot).

## 1. Sources

All fetched with ordinary public requests (no login, no key, no bypass). robots.txt was checked where one exists: artificialanalysis.ai and
livebench.ai allow everything; gorilla.cs.berkeley.edu and tbench.ai serve none (404).

| Source id | What / where | Capability | Status of its rows | Notes |
|---|---|---|---|---|
| lmarena | LMArena text, HF datasets-server | general (overall only) | VERIFIED | existing |
| aider | Aider polyglot YAML on GitHub | coding | VERIFIED | existing |
| swe-bench | swebench.github.io `leaderboards.json`, Verified, uniform mini-SWE-agent rows | coding | VERIFIED | existing |
| epoch-eci | epoch.ai `eci_scores.csv` | general | REPORTED (aggregate of mixed runs) | existing |
| livebench | LiveBench `table_*.csv`, coding | coding | VERIFIED | existing |
| livebench-reasoning | same table, Reasoning category (zebra_puzzle, spatial, logic_with_navigation, theory_of_mind); a model missing a task is dropped, never averaged over fewer | reasoning | VERIFIED | new |
| bfcl | gorilla.cs.berkeley.edu/data_overall.csv, BFCL V4 Overall Acc; `(FC)`/`(Prompt)` is a mode, best per model | tool-calling | VERIFIED | new |
| bfcl-websearch | same file, Web Search Acc | research | VERIFIED | new |
| terminal-bench | tbench.ai/leaderboard: no API; rows are in the page's own data payload (Terminal-Bench 4.1). Best row per model; agent scaffold + effort kept as evaluation config | coding | REPORTED (scaffold differs per row) | new, page-scrape: breaks loudly if the shape changes |
| browsergym-webarena, browsergym-workarena-l1 | ServiceNow BrowserGym leaderboard Space on Hugging Face, `results/<agent>/<bench>.json`; protocol flags stored per row | browser | REPORTED (community submissions) | new |
| openrouter-aa-intelligence / -coding / -agentic | Artificial Analysis indices as relayed in OpenRouter's documented `GET /api/v1/models` (`benchmarks.artificial_analysis`) | reasoning / coding / tool-calling | REPORTED (secondary relay) | new |
| openrouter-context | the same endpoint's `context_length` | long-context | REPORTED, quality `declared` | a stated window, NOT retrieval quality |

Looked at and deliberately not ingested (`NOT_INGESTED` in `sources.ts`, surfaced by `GET /api/benchmarks`):

- Artificial Analysis' own API: V2 needs an API key (401 without; the legacy `/api/v2/data/*` endpoints return 410 since 2026-11-04). The same indices are read as a labelled relay instead.
- OpenRouter rankings (`/rankings`): token share is popularity, not capability. A source whose capability is `popularity` yields no records and feeds no score (tested).
- Official model cards / provider docs: unstructured prose; no stable machine form. Not scraped.
- SWE-bench and BrowserGym are read from their data repositories rather than the HTML pages (same numbers, stable format).

Incompatible benchmark types are never merged: each capability averages the model's percentile only over sources tagged with that capability,
and each source's percentile is within that source. The overall score (the one the calibrated thresholds apply to) still uses exactly the five
original sources (`meta.overall`); the new sources feed per-capability scores only, so the thresholds were not disturbed.

## 2. Record schema, evidence status, migration

`BenchmarkRecordSchema` (zod, `records.ts`): model, provider (+ `providerBasis` source/inferred/unknown), benchmark name, benchmark version,
metric, score, source URL, publication date, retrieval date, evaluation configuration, evidence quality
(`primary-uniform | primary | secondary-relay | declared | internal-graded`), freshness (`ageDays`, `fresh <=90 d | aging <=180 d | stale`, and whether
the age counts from publication or retrieval) and status.

Status: `VERIFIED` (neutral evaluator publishes raw rows with a uniform setup, or this harness measured and graded it by tests), `REPORTED`
(stated by someone: self-submitted, relayed, or provider-declared), `ESTIMATED` (derived here, never counts as measured), `UNKNOWN` (no usable
evidence or an unregistered source), `OUTDATED` (was VERIFIED/REPORTED but older than 180 days by its own date, else by retrieval date). The record
keeps `statusBeforeAging`; `store.records()` re-ages as of now, so a cache fetched months ago reads OUTDATED without a refresh.

Cache version 2 stores per-source `meta` and the `records`. A version 1 file is migrated on load (provenance attached by source id, an unregistered
id becomes UNKNOWN, no data dropped) and rewritten once as version 2 (`migratedFrom: 1`). Tested with a hand-written v1 file.

## 3. Live refresh results (real network, run 2026-11-23, temp dir, not the data dir)

`npx tsx scripts/bench_refresh_check.ts --json ...` (one try per source, failed sources retried in later rounds):

| Source | Result | Entries | Records by status | Published (newest row) |
|---|---|---|---|---|
| lmarena | OK | 427 | VERIFIED 427 | 2026-11-22 |
| aider | OK | 65 | OUTDATED 65 | 2025-10-03 |
| swe-bench | OK | 43 | OUTDATED 43 | 2026-02-26 |
| epoch-eci | OK | 258 | REPORTED 54, OUTDATED 204 | 2026-11-17 |
| livebench | OK | 28 | VERIFIED 28 | 2026-06-25 |
| livebench-reasoning | OK | 28 | VERIFIED 28 | 2026-06-25 |
| bfcl | OK | 83 | VERIFIED 83 | none given (aged from retrieval) |
| bfcl-websearch | OK | 83 | VERIFIED 83 | none given |
| terminal-bench | OK | 54 | REPORTED 52, OUTDATED 2 | 2026-11-18 |
| browsergym-webarena | OK | 11 | OUTDATED 11 | 2026-03-10 |
| browsergym-workarena-l1 | OK | 16 | OUTDATED 16 | 2026-03-12 |
| openrouter-aa-intelligence | OK | 65 | REPORTED 65 | none given |
| openrouter-aa-coding | FAILED: "no models with ...coding_index" | 0 | - | - |
| openrouter-aa-agentic | FAILED: "no models with ...agentic_index" | 0 | - | - |
| openrouter-context | OK | 381 | REPORTED 381 | none given |

13 of 15 sources succeeded; 1542 records (VERIFIED 649, REPORTED 552, OUTDATED 341). The two failures are real, not transport errors: today OpenRouter
returns `null` for the coding and agentic indices on every model (only the intelligence index is populated), so those sources report a clear error and
keep nothing; they will start working by themselves when the field is filled. Retried in rounds 2 and 3 of the script with the same answer.
Sample per-capability levels from this refresh (measured evidence only): claude-opus-4-5 coding MAX(74), reasoning MEDIUM(37), tool-calling EXTRA(100),
research EXTRA(100), browser unmeasured; gpt-5 coding EXTRA(98, OUTDATED), browser EXTRA(93, OUTDATED); gemini-2.5-pro coding LOW(31, OUTDATED).
Many Aider/SWE-bench/BrowserGym rows are flagged OUTDATED because those boards have not been updated for 6+ months: their levels are kept but marked `stale`.

## 4. Per-capability levels

`levelResolver.resolveCapabilities(modelId)` (router/levels.ts) returns, for coding, reasoning, tool-calling, browser, research, long-context and
reliability: `level` (or `null`), `basis` (`benchmark | outcomes | none`), `unmeasured`, `score`, `evidence` (best status), `stale`, `sources`, `reasons`.
A capability with no measuring source has `level: null, unmeasured: true`: it is never filled from the overall level, a name, or a vendor claim (tested,
including "a model can be MAX/EXTRA at coding and LOW at browser"). Sources whose rows are all OUTDATED are used only when no current source exists, and
then `stale: true`. Reliability comes from the existing outcome ledger via the new `modelReliability` (a verified gap: `ReliabilityIndex.score` needs an app),
needs `RELIABILITY_MIN_N = 10` decayed outcomes, and uses its own pass-rate bands (`RELIABILITY_BANDS`, a proposal: there is no population to calibrate on yet).
Wiring: `registerBenchmarkRoutes` calls `levelResolver.configureCapabilities(...)`; endpoints `GET /api/benchmarks/capabilities?model=` and `/records`.
The existing `deriveLevel`/`resolve` (overall level, `basis`, `unmeasured`) is unchanged.

## 5. Level thresholds: evidence

**Recalibrated 2026-12-10: 0 / 34 / 56 / 71 / 82 → 0 / 57 / 76 / 89 / 97.** `scripts/calibrate_levels.ts` now samples every model id the running harness lists
for its providers (533 ids), keeps those matched confidently in at least two overall sources and collapses aliases of one model, so the sample is
the catalog a user can actually route to: 115 distinct models. Every source answered, lmarena included (427 entries). Distribution: min 16.3, P25 57.5,
median 74.1, P75 86.7, P80 89.5, P95 97.1, max 99.6 → proposed minScores 0/57/76/89/97, which puts 29 / 34 / 28 / 17 / 7 models in LOW / MEDIUM / HIGH /
MAX / EXTRA (25% / 30% / 24% / 15% / 6%). Under the old thresholds 37 of those 115 models were EXTRA (32%), against the top-5% band the levels describe,
so keeping them was no longer defensible.

The earlier decision kept 0/34/56/71/82: a 53-id sample gave 95% bootstrap intervals MEDIUM [30,43], HIGH [43,58], MAX [56,73], EXTRA [70,83] that each
contained the current threshold. That sample was dominated by older hand-picked ids and lmarena was missing, which biased it low. The script prints the
numbers and changes no file; apply them in `LEVEL_TABLE` only when the sample reaches `MIN_CALIBRATION_SAMPLE`.

## 6. Internal application benchmark

Design (`internal-suite.ts`, `internal.ts`): combinations of application / provider / model / reasoning effort / connection method (`Combo`) run ten tasks, one per
category: repo understanding, simple coding, multi-file implementation, debugging, bug fix, refactoring, testing, architecture reasoning, coding tool use, long context
(36 modules, about 100 KB, with decoy and superseded values). Each run gets a fresh temp repository outside every project (removed afterwards, only if it carries our marker).

Grading is by processes and diffs run by the harness, never by a model, and a model's claim is not an input: `node --check` on every `.js` (build), hidden tests copied in only
after the agent finishes (tests), SHA-256 comparison of protected files (tests/fixtures/tools unchanged), answer files compared with values computed from the repository itself
(require graph, tool output), mutation grading for the "write tests" task (the agent's tests must pass on the real code and kill at least 3 of 4 broken versions), and a tool-call log
for the tool-use task. Measured per run: completed, build, tests, patch correctness (`pass = completed AND patch correct`), time to first response, total duration, tokens
when the agent reports them, error class, session stability (no restart/timeout/crash). Aggregated per combination, per category and per capability (completion/build/test/patch/pass/
failure/stability rates, medians, token totals). Each run is written to the existing outcome ledger as a verified outcome (hash of the prompt, never its text), and a VERIFIED,
`internal-graded` record per (combination, capability) is stored. Those internal pass rates feed the reliability capability through the ledger; they are not mapped to levels
directly (no calibration population yet).

Safety: dry run by default; a quota/priced/unknown combination needs `confirmPaid`; the run cap (default 30, hard 200) cuts the costliest first; real runs use the headless
adapter (`headlessAgent`, edit access confined to the temp repo). API: `GET /api/benchmarks/internal/suite`, `POST /api/benchmarks/internal/run`.

## 7. Tests

| Check | Result |
|---|---|
| `tests/benchmarks-records.test.ts` (19: schema, status/ageing, migration, new-source parsing with fake fetch, failure isolation, capability levels, popularity excluded, no fetch per prompt, reliability) | PASS |
| `tests/benchmarks-internal.test.ts` (26: all 10 graders reject the seed and accept the reference, grader cannot be fooled by edited tests / syntax errors / trivial tests / missing tool run / decoy answers, dry-run default, cost gate, lying/crashing/hanging/restarting fake agents, comparison of combinations, records, routes) | PASS |
| existing `benchmarks`, `levels`, `outcomes`, `performance`, `verify`, `verify-persist` tests (177 tests with the two above) | PASS |
| `npx tsc --noEmit -p packages/server` | PASS (no output) |
| Live refresh of the sources | RAN: 13/15 OK, 2 failed with a stated reason (section 3) |
| `scripts/calibrate_levels.ts` | RAN (section 5); thresholds unchanged |
| `scripts/bench_app_check.ts internal` (oracle fake agent) | RAN: reference patches 10/10 PASS, do-nothing agent 0/10 |
| Internal suite against real applications/models | **NOT RUN**: every installed CLI agent spends the user's own quota (cost class `quota`), no local model server (Ollama) was running, and no free provider was connected; it needs an explicit `confirmPaid` from the user. |

## 8. Limitations

- Long-context is the percentile of a provider-**declared** window; it says nothing about quality at length (the label `declared` is on every such record). Treat it as capacity only.
- No public source here measures reliability or research well: research is BFCL web search only; reliability exists only once the outcome ledger has 10+ outcomes of the model.
- Terminal-Bench is read from the page payload and will fail loudly (old data kept) if the site changes; BFCL gives no publication date, so it ages from retrieval.
- Name matching is token-exact; models listed under a different name (for example `qwen3-coder` today) stay unmeasured rather than guessed.
- Artificial Analysis coding/agentic indices were empty at OpenRouter on the day of the run; AA's own API needs a key and is not used.
- Overall-score thresholds come from one snapshot and a hand-picked list of 73 ids; the bootstrap shows they are within noise, not that they are optimal.
- Changes needed outside my scope (not made): none required. Optional: `web`/`shared` could display `records`, `capabilities` and the internal suite; `context.ts` could call `levelResolver.resolveCapabilities` in the router list (the route registration already configures it).
