# Model levels (five levels, harness-side)

The harness classifies every model and app into five levels:

    LOW < MEDIUM < HIGH < MAX < EXTRA

This is the user's own definition (the "MODEL QUALITY LEVELS" part of the universal-harness brief): LOW is basic
tasks, MEDIUM normal development, HIGH complex implementation and debugging, MAX advanced multi-step engineering,
EXTRA the strongest available. Levels must come from evidence, not from names, parameter counts or reputation, and
unknown evidence must not be treated as a verified high level.

Code: `packages/server/src/router/levels.ts`. The one table that holds the ids, labels, score thresholds and wire
mapping is `LEVEL_TABLE`; renaming a level or moving a threshold is a one-line change there.

## The wire format does not change

The trained routing model (vci_brain) sees only `tier: strong | balanced | fast` per candidate
(`openclaw/policy.ts` `WireCandidate`, vci_brain control format). The five levels are never sent. They are mapped
down with `levelToWire` when `toWireCandidates` builds the brain's list:

| Level | Wire tier |
|---|---|
| LOW | fast |
| MEDIUM | balanced |
| HIGH, MAX, EXTRA | strong |

## How a level is derived (`deriveLevel`)

1. Manual override: the user's own setting for a model (pool key first, then model id). Basis `override`.
2. Benchmark score: an optional `BenchmarkScorer` (a function from model id to a 0-100 score, or null). The score
   maps by `LEVEL_TABLE.minScore` (calibrated thresholds 0 / 57 / 76 / 89 / 97, see "Calibration" below). Basis
   `benchmark`, confidence `measured`, and `sources` names the leaderboards that contributed. In the server the default scorer is the mean of the coding and
   reasoning priors from the user's benchmark file (`context.ts`); another source replaces it with
   `levelResolver.configure({ score })`.
3. Estimate from catalog data, when there is no score. Basis `estimate`, confidence `estimated`:
   - start from the catalog's existing three-tier value (`tierOf`: fast = LOW, balanced = MEDIUM, strong = HIGH);
   - context window under 8k tokens caps at LOW, under 32k at MEDIUM;
   - a stated input price of $5 per million or more raises to at least HIGH; a stated price above 0 and at most
     $0.25 caps at MEDIUM (a price of 0 means "none given" and changes nothing);
   - never above HIGH: MAX and EXTRA need measured evidence.

Each result carries `reasons` (what was used), so a UI can explain it. With no signals beyond the catalog tier, the
level maps back to the same wire tier as before, so existing routing is unchanged until evidence says otherwise.

## Where the level is exposed

- `GET /api/inventory/candidates`: each candidate has `level` and `levelBasis` (the strongest level among the app's
  usable models) next to `tier` (the wire tier derived from it). `wire` is unchanged and has no `level`.
- `GET /api/router/pool`: each model has `level` and `levelBasis`; `tier` stays the catalog value.
- `ModelRouter.rank()` candidates and `GET /api/router/cli` previews carry `level` (and `tier`) and an `explain` object;
  `GET /api/router/ranking?level=easy|medium|hard` returns the full explained ranking (`RANKING.md`).
- `GET /api/router/levels` lists the levels and manual overrides; `PUT /api/router/levels` with
  `{ key, level | null }` sets or clears an override (key is a pool key or model id). Overrides persist under
  `router.levelOverrides` in the user settings.

## Calibration (2026-12-10)

The benchmark score (`benchmarks/store.ts` `scoreFor`) is the mean of the model's PERCENTILE (0-100) inside each
public leaderboard that matched it confidently (lmarena, aider, swe-bench, epoch-eci, livebench). A percentile is
already comparable across sources with different metrics (Elo, pass rate, index), which is why the levels are bands
of that scale and not raw metric cut-offs. Because the percentile is taken among every model a leaderboard lists
(including many old and small ones), the score of the models people actually run is spread over the whole range.

`scripts/calibrate_levels.ts` does a real refresh into `os.tmpdir()` (a failed source is retried up to 3 times, a
minute apart), then samples every model id the running harness lists for its providers (`GET /api/providers`, token
from `~/.harness/data/api-token`; the curated fallback list is used only while the server is down), keeps those that
matched in at least two overall sources, and collapses aliases of one model (identity is the matched leaderboard row,
lmarena's name preferred). Thresholds are quantiles of that sample (`LEVEL_BAND_CUTS` in `levels.ts`): LOW is the
bottom 25%, MEDIUM the next 30%, HIGH the next 25%, MAX the next 15%, EXTRA the top 5%. Each threshold is the
quantile rounded down, applied only when the sample has at least `MIN_CALIBRATION_SAMPLE` = 25 models.

Result of the run on 2026-12-10 (every source answered, including lmarena with 427 entries):

| | |
|---|---|
| candidate ids / unmatched / matched in one source only | 533 / 328 / 52 |
| sample (distinct models matched in two or more sources) | 115 models, so the thresholds were applied |
| score distribution | min 16.3, P25 57.5, median 74.1, P75 86.7, P80 89.5, P95 97.1, max 99.6 |

| Level | old minScore | new minScore | band |
|---|---|---|---|
| LOW | 0 | 0 | bottom 25% |
| MEDIUM | 34 | 57 | P25 |
| HIGH | 56 | 76 | P55 |
| MAX | 71 | 89 | P80 |
| EXTRA | 82 | 97 | P95 |

Models per level in the sample: LOW 29, MEDIUM 34, HIGH 28, MAX 17, EXTRA 7 (25% / 30% / 24% / 15% / 6%). The
previous thresholds (calibrated 2026-11-16 on 28 hand-picked ids, with lmarena down) put 37 of these 115 models at
EXTRA, a third of the catalog against the top 5% the bands describe, so they were replaced. Examples: gemini-4-neon
99.6 EXTRA; claude-opus-5-5 98.5 EXTRA; claude-sonnet-5-5 93.6 MAX; gemini-3.8-flash 93.7 MAX; qwen3.8-27b 78.2
HIGH; gpt-oss-120b 38.6 LOW. The wire mapping is unchanged (low = fast, medium = balanced, high/max/extra = strong).

Limits of this calibration: the sample is the provider catalogs, so it leans towards current models and drops ids no
leaderboard lists yet; a score is a percentile, not an absolute capability; and leaderboards change, so re-run the
script after a refresh and move the numbers in `LEVEL_TABLE` if the distribution shifts.

## Ranking

The levels now decide the router's order: `LEVEL_FIT` in `levels.ts` is the one fit table, used by `router.ts` and
`models.ts`. See `RANKING.md`.

## Not done / limits

- The catalog has no price data today; the price signal is accepted by `deriveLevel` but nothing fills it yet.
- Levels are per model, not per task dimension (coding, browser, long context) as the brief describes; that needs
  per-dimension benchmark data.
