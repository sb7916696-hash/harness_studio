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
   maps by `LEVEL_TABLE.minScore` (calibrated thresholds 0 / 34 / 56 / 71 / 82, see "Calibration" below). Basis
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

## Calibration (2026-11-16)

The benchmark score (`benchmarks/store.ts` `scoreFor`) is the mean of the model's PERCENTILE (0-100) inside each
public leaderboard that matched it confidently (lmarena, aider, swe-bench, epoch-eci, livebench). A percentile is
already comparable across sources with different metrics (Elo, pass rate, index), which is why the levels are bands
of that scale and not raw metric cut-offs. Because the percentile is taken among every model a leaderboard lists
(including many old and small ones), the score of the models people actually run is spread over the whole range.

`scripts/calibrate_levels.ts` does a real refresh into `os.tmpdir()` (a failed source is retried up to 3 times, a
minute apart), scores a list of 73 real model ids, keeps those that matched in at least two sources, and proposes
thresholds as quantiles of that sample (`LEVEL_BAND_CUTS` in `levels.ts`): LOW is the bottom 25%, MEDIUM the next
30%, HIGH the next 25%, MAX the next 15%, EXTRA the top 5%. Each threshold is the quantile rounded down. The
thresholds are applied only when the sample has at least `MIN_CALIBRATION_SAMPLE` = 25 models.

Result of the run on 2026-11-16 (sources that answered: aider 65 entries, swe-bench 43, epoch-eci 256, livebench
28; lmarena timed out on all three tries, so it is not in these numbers):

| | |
|---|---|
| candidate ids / unmatched / matched in one source only | 73 / 15 / 30 |
| sample (matched in two or more sources) | 28 models, so the thresholds were applied |
| score distribution | min 13.4, P25 34.1, median 54.1, P75 69.3, max 85.7 |

| Level | old minScore | new minScore | band |
|---|---|---|---|
| LOW | 0 | 0 | bottom 25% |
| MEDIUM | 40 | 34 | P25 |
| HIGH | 65 | 56 | P55 |
| MAX | 80 | 71 | P80 |
| EXTRA | 92 | 82 | P95 |

Models per level in the sample: LOW 7, MEDIUM 7, HIGH 8, MAX 4, EXTRA 2 (the old thresholds gave 9 / 10 / 5 / 4 / 0:
no model reached EXTRA). Examples: gemini-2.0-flash 13.4 LOW; claude-3.5-sonnet 43.6 MEDIUM; claude-sonnet-4-5 72.6
MAX; gpt-5 85.7 EXTRA. The wire mapping is unchanged (low = fast, medium = balanced, high/max/extra = strong).

Limits of this calibration: 28 models is a small sample, the model list is hand-picked and unmatched ids are dropped
(so recent releases that no leaderboard lists yet are missing), and lmarena was down. Re-run the script when more
sources answer and move the numbers in `LEVEL_TABLE` if the distribution shifts.

## Ranking

The levels now decide the router's order: `LEVEL_FIT` in `levels.ts` is the one fit table, used by `router.ts` and
`models.ts`. See `RANKING.md`.

## Not done / limits

- The catalog has no price data today; the price signal is accepted by `deriveLevel` but nothing fills it yet.
- Levels are per model, not per task dimension (coding, browser, long context) as the brief describes; that needs
  per-dimension benchmark data.
