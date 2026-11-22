/**
 * Performance aggregates over the outcome ledger's rows. Pure: rows in, numbers out. Every figure comes from a recorded row;
 * nothing is estimated. A row with durationMs 0 has no measured latency and is left out of latency figures (never counted as 0 ms).
 * Tokens per second is not in the ledger, so it is reported as not recorded rather than guessed.
 */
export interface PerfRow {
  at: number;
  app: string;
  model: string;
  result: string;
  errorClass?: string;
  durationMs?: number;
}

export interface Latency { p50: number; p90: number; p99: number }
export interface GroupStats {
  count: number;
  pass: number;
  fail: number;
  /** 0..1 */
  successRate: number;
  /** null when no row of the group has a measured duration. */
  latencyMs: Latency | null;
  /** Rows with a measured duration. */
  timedCount: number;
  errors: Record<string, number>;
}
export interface AppStats extends GroupStats { app: string; models: Array<GroupStats & { model: string }> }
export interface Bucket { start: number; calls: number; pass: number; /** null when no calls. */ successRate: number | null }
export interface PerformanceAggregates {
  total: number;
  overall: GroupStats;
  apps: AppStats[];
  errors: Array<{ errorClass: string; count: number }>;
  hourly: Bucket[];
  daily: Bucket[];
  /** The ledger does not record token counts, so a rate cannot be computed. */
  tokensPerSecond: null;
  oldestAt: number | null;
  newestAt: number | null;
}

export const HOURS = 48;
export const DAYS = 30;
export const MAX_ROWS = 50_000;
export const MAX_MODELS_PER_APP = 40;
export const MAX_APPS = 60;
const HOUR = 3_600_000;

/** Nearest-rank percentile of an ascending array; null when empty. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1]!;
}

interface Acc { pass: number; fail: number; durations: number[]; errors: Map<string, number> }
const newAcc = (): Acc => ({ pass: 0, fail: 0, durations: [], errors: new Map() });

function errorOf(r: PerfRow): string {
  return typeof r.errorClass === "string" && r.errorClass !== "" ? r.errorClass : "other";
}

function add(a: Acc, r: PerfRow): void {
  if (r.result === "pass") a.pass++;
  else {
    a.fail++;
    const e = errorOf(r);
    a.errors.set(e, (a.errors.get(e) ?? 0) + 1);
  }
  if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0) a.durations.push(r.durationMs);
}

function finish(a: Acc): GroupStats {
  const d = [...a.durations].sort((x, y) => x - y);
  const count = a.pass + a.fail;
  return {
    count, pass: a.pass, fail: a.fail, successRate: count === 0 ? 0 : a.pass / count,
    latencyMs: d.length === 0 ? null : { p50: percentile(d, 50)!, p90: percentile(d, 90)!, p99: percentile(d, 99)! },
    timedCount: d.length,
    errors: Object.fromEntries([...a.errors.entries()].sort((x, y) => y[1] - x[1])),
  };
}

export function startOfLocalDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function makeBuckets(starts: number[]): { buckets: Bucket[]; index: Map<number, number> } {
  return { buckets: starts.map((start) => ({ start, calls: 0, pass: 0, successRate: null })), index: new Map(starts.map((s, i) => [s, i])) };
}

function wellFormed(r: PerfRow): boolean {
  return r !== null && typeof r === "object" && typeof r.app === "string" && r.app !== "" && typeof r.model === "string" &&
    typeof r.at === "number" && Number.isFinite(r.at) && (r.result === "pass" || r.result === "fail");
}

export function aggregate(input: readonly PerfRow[], now: number): PerformanceAggregates {
  // Bounded: only the newest MAX_ROWS rows, and only well-formed ones.
  const rows = (input.length > MAX_ROWS ? input.slice(-MAX_ROWS) : input).filter(wellFormed);

  const overall = newAcc();
  const apps = new Map<string, { acc: Acc; models: Map<string, Acc> }>();
  const errors = new Map<string, number>();

  const hourEnd = Math.floor(now / HOUR) * HOUR;
  const hourly = makeBuckets(Array.from({ length: HOURS }, (_, i) => hourEnd - (HOURS - 1 - i) * HOUR));
  const dayStarts: number[] = [];
  const today = startOfLocalDay(now);
  for (let i = DAYS - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dayStarts.push(startOfLocalDay(d.getTime() + 12 * HOUR));
  }
  const daily = makeBuckets(dayStarts);
  let oldest: number | null = null;
  let newest: number | null = null;

  for (const r of rows) {
    add(overall, r);
    let a = apps.get(r.app);
    if (a === undefined) { a = { acc: newAcc(), models: new Map() }; apps.set(r.app, a); }
    add(a.acc, r);
    let m = a.models.get(r.model);
    if (m === undefined) { m = newAcc(); a.models.set(r.model, m); }
    add(m, r);
    if (r.result === "fail") { const e = errorOf(r); errors.set(e, (errors.get(e) ?? 0) + 1); }
    oldest = oldest === null ? r.at : Math.min(oldest, r.at);
    newest = newest === null ? r.at : Math.max(newest, r.at);
    for (const [set, key] of [[hourly, Math.floor(r.at / HOUR) * HOUR], [daily, startOfLocalDay(r.at)]] as const) {
      const i = set.index.get(key);
      if (i === undefined) continue;
      const b = set.buckets[i]!;
      b.calls++;
      if (r.result === "pass") b.pass++;
    }
  }
  for (const b of [...hourly.buckets, ...daily.buckets]) b.successRate = b.calls === 0 ? null : b.pass / b.calls;

  const appStats: AppStats[] = [...apps.entries()].map(([app, v]) => ({
    app, ...finish(v.acc),
    models: [...v.models.entries()].map(([model, acc]) => ({ model, ...finish(acc) })).sort((x, y) => y.count - x.count || x.model.localeCompare(y.model)).slice(0, MAX_MODELS_PER_APP),
  })).sort((x, y) => y.count - x.count || x.app.localeCompare(y.app)).slice(0, MAX_APPS);

  return {
    total: rows.length, overall: finish(overall), apps: appStats,
    errors: [...errors.entries()].map(([errorClass, count]) => ({ errorClass, count })).sort((x, y) => y.count - x.count),
    hourly: hourly.buckets, daily: daily.buckets, tokensPerSecond: null, oldestAt: oldest, newestAt: newest,
  };
}
