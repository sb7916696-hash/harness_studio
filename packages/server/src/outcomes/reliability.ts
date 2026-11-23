/**
 * Per-(app, model, intent, level) reliability from the ledger.
 *
 * - Decay: each outcome's weight halves every HALF_LIFE_DAYS, so last week's behaviour outweighs
 *   last year's.
 * - Smoothing: a Beta-style estimate (weighted passes + K * prior) / (weighted n + K). The prior is
 *   the parent's score: cell -> (app, model, level) -> (app, model) -> app -> 0.5. One lucky pass
 *   never reads as 100%.
 * - Weights by error class: quota/auth carry no quality signal (weight 0); busy/timeout/network/
 *   no-way-in count as half a failure; every other failure is a full one.
 */
import type { ErrorClass, Intent, Level, Outcome, ReliabilityRow } from "./types.js";

export const HALF_LIFE_DAYS = 14;
export const SMOOTHING_K = 4;
export const UNVERIFIED_PASS_WEIGHT = 0.5;
const DAY = 86_400_000;
const SEP = "\u0000";

const FAIL_WEIGHT: Record<ErrorClass, number> = {
  none: 1, quota: 0, auth: 0, busy: 0.5, timeout: 0.5, network: 0.5,
  "no-way-in": 0.5, "bad-output": 1, denied: 1, exit: 1, "verify-failed": 1, other: 1,
};

interface Acc { pass: number; fail: number; passes: number; fails: number; lastAt: number }
const newAcc = (): Acc => ({ pass: 0, fail: 0, passes: 0, fails: 0, lastAt: 0 });
const rate = (a: Acc, prior: number) => (a.pass + SMOOTHING_K * prior) / (a.pass + a.fail + SMOOTHING_K);
const round = (n: number) => Math.round(n * 10_000) / 10_000;

export interface ReliabilityIndex {
  rows: ReliabilityRow[];
  /** Score for a cell, backing off when it has no evidence; undefined when the model has none at all. */
  score(q: { app: string; model: string; level: Level; intent?: Intent }): number | undefined;
}

/**
 * One reliability figure for a MODEL across every app that ran it (the capability view in router/levels.ts has no app): the
 * evidence-weighted mean of that model's cell scores, with the decayed evidence behind it. Model ids compare case-insensitively.
 * Null when the ledger has no outcome of that model. (Verified gap: `ReliabilityIndex.score` needs an app.)
 */
export function modelReliability(rows: readonly ReliabilityRow[], model: string): { score: number; effectiveN: number } | null {
  const mine = rows.filter((r) => r.model.toLowerCase() === model.toLowerCase());
  const n = mine.reduce((a, r) => a + r.effectiveN, 0);
  if (mine.length === 0 || n <= 0) return null;
  return { score: round(mine.reduce((a, r) => a + r.score * r.effectiveN, 0) / n), effectiveN: round(n) };
}

export function computeReliability(outcomes: Outcome[], now: number): ReliabilityIndex {
  const cell = new Map<string, Acc>();
  const byLevel = new Map<string, Acc>();
  const byModel = new Map<string, Acc>();
  const byApp = new Map<string, Acc>();
  const add = (m: Map<string, Acc>, key: string, o: Outcome, w: number) => {
    const a = m.get(key) ?? newAcc();
    if (o.result === "pass") { a.pass += w; a.passes++; } else { a.fail += w; a.fails++; }
    a.lastAt = Math.max(a.lastAt, o.at);
    m.set(key, a);
  };
  for (const o of outcomes) {
    const decay = 0.5 ** (Math.max(0, now - o.at) / (HALF_LIFE_DAYS * DAY));
    // An unverified pass (the harness could not check the change) carries half the evidence of a verified one.
    const w = decay * (o.result === "pass" ? (o.verified === false ? UNVERIFIED_PASS_WEIGHT : 1) : FAIL_WEIGHT[o.errorClass]);
    add(cell, [o.app, o.model, o.intent, o.level].join(SEP), o, w);
    add(byLevel, [o.app, o.model, o.level].join(SEP), o, w);
    add(byModel, [o.app, o.model].join(SEP), o, w);
    add(byApp, o.app, o, w);
  }
  // Each level's prior is the rate of the evidence ABOVE it that is not the level's own (the model's other levels, the app's
  // other models), so evidence is never counted twice and a lone outcome is smoothed against a flat 0.5.
  const none: Acc = newAcc();
  const rest = (parent: Acc | undefined, child: Acc | undefined): Acc => ({ ...none, pass: Math.max(0, (parent?.pass ?? 0) - (child?.pass ?? 0)), fail: Math.max(0, (parent?.fail ?? 0) - (child?.fail ?? 0)) });
  const modelPrior = (app: string, model: string) => rate(rest(byApp.get(app), byModel.get(app + SEP + model)), 0.5);
  const levelPrior = (app: string, model: string, level: string) => rate(rest(byModel.get(app + SEP + model), byLevel.get([app, model, level].join(SEP))), modelPrior(app, model));
  const levelRate = (app: string, model: string, level: string) => rate(byLevel.get([app, model, level].join(SEP)) ?? none, levelPrior(app, model, level));
  const cellRate = (app: string, model: string, intent: string, level: string, a: Acc) =>
    rate(a, rate(rest(byLevel.get([app, model, level].join(SEP)), a), levelPrior(app, model, level)));

  const rows: ReliabilityRow[] = [];
  for (const [key, a] of cell) {
    const [app, model, intent, level] = key.split(SEP) as [string, string, Intent, Level];
    const n = a.pass + a.fail;
    rows.push({ app, model, intent, level, passes: a.passes, fails: a.fails, effectiveN: round(n), score: round(cellRate(app, model, intent, level, a)), confidence: round(n / (n + SMOOTHING_K)), lastAt: a.lastAt });
  }
  rows.sort((x, y) => y.score - x.score || y.effectiveN - x.effectiveN);

  return {
    rows,
    score({ app, model, level, intent }) {
      if (!byModel.has(app + SEP + model)) return undefined;
      if (intent !== undefined) {
        const a = cell.get([app, model, intent, level].join(SEP));
        if (a !== undefined) return cellRate(app, model, intent, level, a);
      }
      return levelRate(app, model, level);
    },
  };
}
