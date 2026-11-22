# Capability ranking (levels in the router, and why a model ranks where it does)

Code: `packages/server/src/router/levels.ts` (fit table), `router.ts` and `models.ts` (scoring), `ranking.ts`
(explanation). Levels themselves are described in `MODEL_TIERS.md`.

## How a candidate is scored

The router rates a prompt `easy`, `medium` or `hard` (`rate.ts`). Every usable model gets a five-level class
(`deriveLevel`: manual override, then benchmark score, then an estimate capped at HIGH) and its score for that rating
is:

    score = fit(rating, level) + the kind's bonus + benchmark prior + test/tools bonuses - spreading penalty

`fit` is `LEVEL_FIT` in `levels.ts`, the only copy of the table (`fitFor(rating, level)`):

| rating \ level | LOW | MEDIUM | HIGH | MAX | EXTRA |
|---|---|---|---|---|---|
| easy | 30 | 15 | 0 | -5 | -10 |
| medium | 10 | 30 | 22 | 10 | 4 |
| hard | 0 | 15 | 30 | 34 | 38 |

- easy prefers LOW then MEDIUM: cheaper and faster, and a strong model's allowance is not burned on a typo.
- medium prefers MEDIUM then HIGH; MAX and EXTRA are kept for harder work.
- hard needs HIGH, MAX or EXTRA first (30 and up); MEDIUM and LOW only follow, and the higher level wins among the
  strong ones.

With estimates only (no benchmark data) a model is LOW, MEDIUM or HIGH, and the LOW/MEDIUM/HIGH numbers equal the old
three-tier table, with one deliberate change: medium work now rates HIGH at 22 instead of 15. Unknown evidence is
never a verified high level: an estimate stays at HIGH at most, so only measured or manual evidence reaches MAX or
EXTRA.

What did not change: open time windows are spent first (`window-scheduler.ts`), resting models are left out (quota
rests), reliability from the outcome ledger only orders candidates whose scores are exactly equal, harness-owned
writes and the paid / local-only limits still filter candidates before scoring, and the wire format to the brain is
still `strong | balanced | fast` (`levelToWire`).

`ModelRouter.rank` (direct models, CLI agents as thinkers, the whole-task last resort) now also applies the
reliability tie-break; before, only `Router.rank` did.

## The explanation (`ranking.ts`)

`rankWithExplanation(modelRouter, router, "easy" | "medium" | "hard", { includeResting })` returns the candidates in
the order the router uses, each with:

```
explain: {
  level, levelBasis,        // "override" | "benchmark" | "estimate"
  levelScore?, levelSources?, // benchmark score 0-100 and the leaderboards behind it
  fit,                      // LEVEL_FIT points for this rating
  windowMin,                // minutes left in the app's daily window, or null
  rest,                     // { until, reason, state? } for a resting model, else null
  reliability,              // outcome-ledger 0..1 (tie-break only), or null
  cost,                     // "local" | "free" | "login" | "paid" | "unknown"
  reasons: string[]         // the same facts as sentences
}
```

Resting models are listed after the live ones (with `rest` set) when `includeResting` is true; the live list never
contains them.

### API

- `GET /api/router/ranking?level=easy|medium|hard[&resting=0]` returns `{ level, candidates: [{ rank, key, label,
  kind, score, tier, level, why, explain }], leftOut }`. `leftOut` is the router's own "why each model was left out"
  text. A missing or unknown `level` is a 400.
- `GET /api/router/cli`: each `preview[level][i]` carries the same optional `explain` object (the schema is
  `RouterExplainSchema` in `packages/shared/src/extensions.ts`; previews show live models only, so `rest` is null).

### Where each field comes from

| field | source |
|---|---|
| level, levelBasis, levelScore, levelSources | `levelResolver` (override from `router.levelOverrides`, score from `benchmarks/store.ts`) |
| fit | `fitFor` |
| windowMin | `Router.windowMinutesLeft` (model pool window) |
| rest | `Router.restOf` |
| reliability | the reliability hook set by `outcomes/` (`Router.setReliability`) |
| cost | direct model: local / free / paid; CLI model: its catalog access (free, login, paid, unknown) |

## Tests

`tests/ranking.test.ts` (fit decides order, overrides, estimate cap, explanation fields, resting, reliability only
on ties, the route and the previews) and `tests/levels.test.ts` (thresholds, calibration helpers, the fit table).

## Existing expectations changed

None in the router, router-session, quota-routing, window-scheduler-router, balance-features, model-pool, connect,
more-ways or outcomes suites. In `levels.test.ts` the threshold assertions moved from 0/40/65/80/92 to the
calibrated 0/34/56/71/82.
