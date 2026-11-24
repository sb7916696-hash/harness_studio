/**
 * Progress report: what succeeds, what fails and whether it is getting better, from data the harness already writes
 * (outcome ledger, task store) plus RLVR trajectories. Read-only: the loaders parse files directly and never construct
 * OutcomeLedger or TaskStore (their constructors may rewrite files on load).
 *
 * Counting rule: a "credited pass" is a pass the harness verified (verified === true). A pass nothing could check, or a legacy
 * row with no verified flag, is an "uncredited pass": it is reported but never counts toward the success rate.
 */
import fs from "node:fs";
import path from "node:path";
import type { Outcome } from "../outcomes/types.js";
import type { TaskRecord } from "../session/task-state.js";
import { readTrajectories, type Trajectory } from "./trajectory.js";

const DAY = 86_400_000;

/* -------------------------------------------------------------- statistics */

export interface Interval { low: number; high: number }

/** Wilson score interval for a proportion (z = 1.96 for 95%). n = 0 gives [0, 1]. */
export function wilson(successes: number, n: number, z = 1.96): Interval {
  if (n <= 0) return { low: 0, high: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export type TrendLabel = "improving" | "flat" | "regressing" | "insufficient data";

export interface TrendResult {
  label: TrendLabel;
  /** Rate now minus rate in the previous window; null when insufficient. */
  delta: number | null;
  /** 95% interval of the difference (Newcombe's hybrid-score method). */
  diffCi: Interval | null;
  recent: { n: number; passes: number; rate: number | null };
  previous: { n: number; passes: number; rate: number | null };
}

/**
 * Compares two proportions. "improving"/"regressing" only when the 95% interval of the difference excludes zero and
 * both samples reach `minSample`; otherwise "flat", or "insufficient data" below the minimum.
 */
export function compareProportions(recent: { n: number; passes: number }, previous: { n: number; passes: number }, minSample: number): TrendResult {
  const rate = (x: { n: number; passes: number }) => (x.n > 0 ? x.passes / x.n : null);
  const base = { recent: { ...recent, rate: rate(recent) }, previous: { ...previous, rate: rate(previous) } };
  if (recent.n < minSample || previous.n < minSample) return { label: "insufficient data", delta: null, diffCi: null, ...base };
  const p1 = recent.passes / recent.n, p2 = previous.passes / previous.n;
  const w1 = wilson(recent.passes, recent.n), w2 = wilson(previous.passes, previous.n);
  const d = p1 - p2;
  const low = d - Math.sqrt((p1 - w1.low) ** 2 + (w2.high - p2) ** 2);
  const high = d + Math.sqrt((w1.high - p1) ** 2 + (p2 - w2.low) ** 2);
  const label: TrendLabel = low > 0 ? "improving" : high < 0 ? "regressing" : "flat";
  return { label, delta: d, diffCi: { low, high }, ...base };
}

/* ------------------------------------------------------------------- cells */

export interface Cell {
  key: string;
  n: number;
  /** Passes the harness verified. */
  creditedPass: number;
  /** Passes nothing verified (or legacy rows): never counted as success. */
  uncreditedPass: number;
  fail: number;
  /** creditedPass / n. */
  rate: number | null;
  ci: Interval | null;
  /** uncreditedPass / n. */
  unverifiedShare: number | null;
}

export const isCredited = (o: Outcome): boolean => o.result === "pass" && o.verified === true;

function cellOf(key: string, rows: readonly Outcome[]): Cell {
  const n = rows.length;
  const creditedPass = rows.filter(isCredited).length;
  const fail = rows.filter((o) => o.result === "fail").length;
  const uncreditedPass = n - creditedPass - fail;
  return {
    key, n, creditedPass, uncreditedPass, fail,
    rate: n > 0 ? creditedPass / n : null,
    ci: n > 0 ? wilson(creditedPass, n) : null,
    unverifiedShare: n > 0 ? uncreditedPass / n : null,
  };
}

function groupBy(rows: readonly Outcome[], key: (o: Outcome) => string): Cell[] {
  const m = new Map<string, Outcome[]>();
  for (const o of rows) {
    const k = key(o);
    const a = m.get(k);
    if (a === undefined) m.set(k, [o]); else a.push(o);
  }
  return [...m.entries()].map(([k, v]) => cellOf(k, v)).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

/* ------------------------------------------------------------ calibration */

export interface CalibrationBin {
  from: number;
  to: number;
  n: number;
  meanConfidence: number | null;
  observedRate: number | null;
}

export interface CalibrationTable {
  /** Only attempts where the brain gave a confidence AND the harness produced a decisive verdict. */
  n: number;
  bins: CalibrationBin[];
  /** Expected calibration error (weighted mean |observed - confidence|); null when insufficient. */
  ece: number | null;
  brier: number | null;
  sufficient: boolean;
  note: string;
}

export function calibrationTable(trajectories: readonly Trajectory[], minSample: number, binCount = 5): CalibrationTable {
  const pts: Array<{ c: number; y: 0 | 1 }> = [];
  for (const t of trajectories) {
    const c = t.decision.brain?.confidence;
    const v = t.verification;
    if (c === undefined || !v.ran || v.source !== "harness" || (v.status !== "pass" && v.status !== "fail")) continue;
    pts.push({ c, y: v.status === "pass" ? 1 : 0 });
  }
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const from = i / binCount, to = (i + 1) / binCount;
    const inBin = pts.filter((p) => p.c >= from && (i === binCount - 1 ? p.c <= to : p.c < to));
    bins.push({
      from, to, n: inBin.length,
      meanConfidence: inBin.length > 0 ? inBin.reduce((s, p) => s + p.c, 0) / inBin.length : null,
      observedRate: inBin.length > 0 ? inBin.reduce((s, p) => s + p.y, 0) / inBin.length : null,
    });
  }
  const sufficient = pts.length >= minSample;
  let ece: number | null = null, brier: number | null = null;
  if (sufficient) {
    ece = bins.reduce((s, b) => (b.n > 0 ? s + (b.n / pts.length) * Math.abs((b.observedRate ?? 0) - (b.meanConfidence ?? 0)) : s), 0);
    brier = pts.reduce((s, p) => s + (p.c - p.y) ** 2, 0) / pts.length;
  }
  return {
    n: pts.length, bins, ece, brier, sufficient,
    note: pts.length === 0 ? "no trajectories carry a brain confidence with a harness verdict yet" : sufficient ? "confidence is read as the brain's probability that its decision ends in a verified pass" : "insufficient data (" + pts.length + " < " + minSample + ")",
  };
}

/* ------------------------------------------------------------ the report */

export interface ProgressInputs {
  outcomes: readonly Outcome[];
  tasks?: readonly TaskRecord[];
  trajectories?: readonly Trajectory[];
}

export interface ProgressOptions {
  now?: number;
  /** Below this many rows in a window or cell, trends say "insufficient data". Default 20. */
  minSample?: number;
  /** Window lengths in days for recent-vs-previous trends. Default [7, 30]. */
  windowDays?: number[];
  /** Number of equal buckets in the rate series. Default 6, each as long as the first window. */
  seriesBuckets?: number;
}

export interface FailureMode { mode: string; count: number; share: number }

export interface ProgressReport {
  generatedAt: number;
  minSample: number;
  source: { outcomes: number; tasks: number; trajectories: number };
  overall: Cell;
  byApp: Cell[];
  byModel: Cell[];
  byLevel: Cell[];
  byIntent: Cell[];
  byConnection: Cell[];
  byErrorClass: Cell[];
  trends: Array<{ windowDays: number; overall: TrendResult; byApp: Array<{ app: string; trend: TrendResult }> }>;
  series: Array<{ from: number; to: number; n: number; rate: number | null }>;
  failureModes: FailureMode[];
  guardReasons: FailureMode[];
  fallbacks: {
    tasks: number;
    tasksWithFallback: number;
    share: number | null;
    byTier: Array<{ tier: string; count: number }>;
    byReason: Array<{ reason: string; count: number }>;
    trajectoryShare: number | null;
  };
  calibration: CalibrationTable;
  taskStore: {
    byStatus: Array<{ status: string; count: number }>;
    byVerification: Array<{ status: string; count: number }>;
    meanAttempts: number | null;
  };
  notes: string[];
}

const count = (xs: readonly string[]): Array<[string, number]> => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

const inWindow = (rows: readonly Outcome[], from: number, to: number): Outcome[] => rows.filter((o) => o.at >= from && o.at < to);
const asWindow = (rows: readonly Outcome[]) => ({ n: rows.length, passes: rows.filter(isCredited).length });

export function buildProgressReport(inputs: ProgressInputs, opts: ProgressOptions = {}): ProgressReport {
  const now = opts.now ?? Date.now();
  const minSample = opts.minSample ?? 20;
  const windowDays = opts.windowDays ?? [7, 30];
  const outcomes = [...inputs.outcomes];
  const tasks = inputs.tasks ?? [];
  const trajectories = inputs.trajectories ?? [];
  const notes: string[] = [];

  const legacy = outcomes.filter((o) => o.result === "pass" && o.verified === undefined).length;
  if (legacy > 0) notes.push(legacy + " pass row(s) predate verification and are counted as uncredited, not as success.");
  if (outcomes.length < minSample) notes.push("only " + outcomes.length + " outcome rows (minimum for trends: " + minSample + " per window).");

  const trends = windowDays.map((w) => {
    const rec = inWindow(outcomes, now - w * DAY, now + 1), prev = inWindow(outcomes, now - 2 * w * DAY, now - w * DAY);
    const apps = [...new Set(rec.concat(prev).map((o) => o.app))].sort();
    return {
      windowDays: w,
      overall: compareProportions(asWindow(rec), asWindow(prev), minSample),
      byApp: apps.map((app) => ({
        app,
        trend: compareProportions(asWindow(rec.filter((o) => o.app === app)), asWindow(prev.filter((o) => o.app === app)), minSample),
      })),
    };
  });

  const bucketDays = windowDays[0] ?? 7;
  const buckets = opts.seriesBuckets ?? 6;
  const series: ProgressReport["series"] = [];
  for (let i = buckets - 1; i >= 0; i--) {
    const to = now - i * bucketDays * DAY + (i === 0 ? 1 : 0), from = now - (i + 1) * bucketDays * DAY;
    const rows = inWindow(outcomes, from, to);
    series.push({ from, to, n: rows.length, rate: rows.length >= minSample ? rows.filter(isCredited).length / rows.length : null });
  }

  const fails = outcomes.filter((o) => o.result === "fail");
  const failureModes = count(fails.map((o) => o.errorClass)).map(([mode, c]) => ({ mode, count: c, share: c / fails.length }));
  const guardCount = count(trajectories.flatMap((t) => t.reward.guard.reasons));
  const guardReasons = guardCount.map(([mode, c]) => ({ mode, count: c, share: c / Math.max(1, trajectories.length) }));

  const withFallback = tasks.filter((t) => t.fallbacks.length > 0);
  const norm = (s: string) => s.toLowerCase().replace(/\d+/g, "#").slice(0, 60);
  const fallbacks: ProgressReport["fallbacks"] = {
    tasks: tasks.length,
    tasksWithFallback: withFallback.length,
    share: tasks.length > 0 ? withFallback.length / tasks.length : null,
    byTier: count(tasks.flatMap((t) => t.fallbacks.map((f) => f.tier))).map(([tier, c]) => ({ tier, count: c })),
    byReason: count(tasks.flatMap((t) => t.fallbacks.map((f) => norm(f.reason)))).slice(0, 10).map(([reason, c]) => ({ reason, count: c })),
    trajectoryShare: trajectories.length > 0 ? trajectories.filter((t) => t.decision.fallbacks.length > 0).length / trajectories.length : null,
  };

  const attempts = tasks.map((t) => t.attempts.length);
  return {
    generatedAt: now, minSample,
    source: { outcomes: outcomes.length, tasks: tasks.length, trajectories: trajectories.length },
    overall: cellOf("all", outcomes),
    byApp: groupBy(outcomes, (o) => o.app),
    byModel: groupBy(outcomes, (o) => o.app + "/" + o.model),
    byLevel: groupBy(outcomes, (o) => o.level),
    byIntent: groupBy(outcomes, (o) => o.intent),
    byConnection: groupBy(outcomes, (o) => o.via),
    byErrorClass: groupBy(fails, (o) => o.errorClass),
    trends, series, failureModes, guardReasons, fallbacks,
    calibration: calibrationTable(trajectories, minSample),
    taskStore: {
      byStatus: count(tasks.map((t) => t.status)).map(([status, c]) => ({ status, count: c })),
      byVerification: count(tasks.map((t) => t.finalVerification?.status ?? "none")).map(([status, c]) => ({ status, count: c })),
      meanAttempts: attempts.length > 0 ? attempts.reduce((a, b) => a + b, 0) / attempts.length : null,
    },
    notes,
  };
}

/* ---------------------------------------------------------- read-only I/O */

function readLines(file: string): string[] {
  try { return fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim() !== ""); } catch { return []; }
}

/** Reads `<dataDir>/outcomes/outcomes.jsonl`, `<dataDir>/task-state.json` and `<dataDir>/rlvr/trajectories.jsonl`. Writes nothing. */
export function loadProgressInputs(dataDir: string): Required<ProgressInputs> {
  const outcomes: Outcome[] = [];
  for (const line of readLines(path.join(dataDir, "outcomes", "outcomes.jsonl"))) {
    try {
      const o = JSON.parse(line) as Outcome;
      if (typeof o.app === "string" && typeof o.model === "string" && (o.result === "pass" || o.result === "fail") && typeof o.at === "number") outcomes.push(o);
    } catch { /* torn line */ }
  }
  let tasks: TaskRecord[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "task-state.json"), "utf-8")) as { version?: number; tasks?: TaskRecord[] } | null;
    if (raw !== null && raw.version === 1 && Array.isArray(raw.tasks)) tasks = raw.tasks.filter((t) => typeof t?.taskId === "string" && Array.isArray(t.attempts) && Array.isArray(t.fallbacks));
  } catch { /* none */ }
  return { outcomes, tasks, trajectories: readTrajectories(path.join(dataDir, "rlvr", "trajectories.jsonl")) };
}

/* --------------------------------------------------------------- markdown */

const pct = (x: number | null): string => (x === null ? "n/a" : (x * 100).toFixed(1) + "%");
const ci = (c: Interval | null): string => (c === null ? "" : "[" + (c.low * 100).toFixed(0) + "-" + (c.high * 100).toFixed(0) + "]");

function table(title: string, cells: readonly Cell[], limit = 15): string {
  if (cells.length === 0) return "### " + title + "\n\n_no data_\n";
  const rows = cells.slice(0, limit).map((c) => "| " + c.key + " | " + c.n + " | " + c.creditedPass + " | " + c.fail + " | " + c.uncreditedPass + " | " + pct(c.rate) + " " + ci(c.ci) + " |");
  return "### " + title + "\n\n| key | n | verified pass | fail | unverified pass | success (95% CI) |\n|---|---:|---:|---:|---:|---|\n" + rows.join("\n") + "\n";
}

export function renderMarkdown(r: ProgressReport): string {
  const L: string[] = [];
  L.push("# RLVR progress report", "", "Generated " + new Date(r.generatedAt).toISOString() + ". Rows: " + r.source.outcomes + " outcomes, " + r.source.tasks + " tasks, " + r.source.trajectories + " trajectories. Minimum sample per window: " + r.minSample + ".", "");
  L.push("Success counts only passes the harness verified. Unverified passes are listed but earn no credit.", "");
  L.push("## Overall", "", "- n = " + r.overall.n + ", verified pass " + r.overall.creditedPass + ", fail " + r.overall.fail + ", unverified pass " + r.overall.uncreditedPass, "- success rate " + pct(r.overall.rate) + " " + ci(r.overall.ci), "");
  L.push("## Trend", "");
  for (const t of r.trends) {
    const o = t.overall;
    L.push("- last " + t.windowDays + " days vs the " + t.windowDays + " before: **" + o.label + "**" + (o.delta !== null && o.diffCi !== null ? " (delta " + (o.delta * 100).toFixed(1) + " pts, 95% CI " + (o.diffCi.low * 100).toFixed(1) + " to " + (o.diffCi.high * 100).toFixed(1) + ")" : "") + "; n " + o.recent.n + " vs " + o.previous.n);
    for (const a of t.byApp) if (a.trend.label !== "insufficient data") L.push("  - " + a.app + ": " + a.trend.label);
  }
  L.push("", "Series (success per " + (r.trends[0]?.windowDays ?? 7) + "-day bucket, oldest first): " + r.series.map((s) => (s.rate === null ? "n/a(" + s.n + ")" : pct(s.rate))).join(", "), "");
  L.push(table("By application", r.byApp), table("By model", r.byModel), table("By level", r.byLevel), table("By intent", r.byIntent), table("By connection", r.byConnection));
  L.push("## Failure modes", "");
  if (r.failureModes.length === 0) L.push("_no failures recorded_"); else for (const f of r.failureModes) L.push("- " + f.mode + ": " + f.count + " (" + pct(f.share) + ")");
  if (r.guardReasons.length > 0) { L.push("", "Reward-guard trips (trajectories):"); for (const g of r.guardReasons) L.push("- " + g.mode + ": " + g.count); }
  L.push("", "## Fallbacks", "", "- tasks with a fallback: " + r.fallbacks.tasksWithFallback + " / " + r.fallbacks.tasks + " (" + pct(r.fallbacks.share) + ")");
  for (const f of r.fallbacks.byReason.slice(0, 5)) L.push("  - " + f.reason + ": " + f.count);
  L.push("", "## Brain calibration", "", "- " + r.calibration.note);
  if (r.calibration.n > 0) {
    L.push("- n = " + r.calibration.n + (r.calibration.ece !== null ? ", ECE " + r.calibration.ece.toFixed(3) + ", Brier " + (r.calibration.brier ?? 0).toFixed(3) : ""), "", "| confidence | n | mean conf | observed pass |", "|---|---:|---:|---:|");
    for (const b of r.calibration.bins) L.push("| " + b.from.toFixed(1) + "-" + b.to.toFixed(1) + " | " + b.n + " | " + (b.meanConfidence === null ? "n/a" : b.meanConfidence.toFixed(2)) + " | " + pct(b.observedRate) + " |");
  }
  L.push("", "## Task store", "", "- by status: " + (r.taskStore.byStatus.map((s) => s.status + " " + s.count).join(", ") || "none"), "- by final verification: " + (r.taskStore.byVerification.map((s) => s.status + " " + s.count).join(", ") || "none"), "- mean attempts per task: " + (r.taskStore.meanAttempts === null ? "n/a" : r.taskStore.meanAttempts.toFixed(2)));
  if (r.notes.length > 0) { L.push("", "## Notes", ""); for (const n of r.notes) L.push("- " + n); }
  return L.join("\n") + "\n";
}
