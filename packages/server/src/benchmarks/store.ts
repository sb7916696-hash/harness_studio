/**
 * The normalised benchmark cache, `<dataDir>/benchmarks/cache.json` (like the outcome ledger and
 * router stores: plain JSON under the data dir, best-effort writes). Refresh is user-triggered
 * (POST /api/benchmarks/refresh) or by the autopilot's scheduled refresh (autopilot/run.ts); nothing here fetches on its own, and
 * scoring reads only this cache, never the network (no web research per prompt). Every source is fetched, retried,
 * timed and cached on its own, so one failing source never discards another's data.
 *
 * Cache version 2 (Phase 7) adds per-source provenance (`meta`) and the typed `records` (records.ts). A version 1 file is migrated on load
 * and written back as version 2.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir } from "@harness-studio/harness";
import { SourceIndex, THRESHOLD } from "./match.js";
import { CAPABILITIES, bestStatus, buildRecords, effectiveStatus, freshnessOf, metaFor, migrateCache, reage, scoredCapability, type BenchmarkRecord, type Freshness } from "./records.js";
import { NOT_INGESTED, SOURCES } from "./sources.js";
import type { BenchmarkCache, BenchmarkSource, Capability, EvidenceStatus, EvidenceQuality, FetchLike, MatchResult, SourceAttempt, SourceKind } from "./types.js";

/** A source fetched successfully within this long is not fetched again unless forced. */
export const MIN_REFRESH_MS = 6 * 3_600_000;
/** A source whose last attempt failed is tried again after this long (sooner only when forced). */
export const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

/** For a coding task, a coding source counts this many times as a general one. */
export const CODING_WEIGHT = 2;

export interface RefreshOptions {
  force?: boolean;
  /** Tries per source (default 2). */
  attempts?: number;
  /** Pause before a retry, times the attempt number (default 1500 ms). */
  retryDelayMs?: number;
  /** Cap on one attempt of one source, all its requests together (default 60 s). */
  sourceTimeoutMs?: number;
  /** Cap on one request (default 20 s). */
  requestTimeoutMs?: number;
  /** Cap on the whole refresh; sources still running at that point fail with an error (default 120 s). */
  deadlineMs?: number;
}

export interface RefreshResult {
  /** Source ids that were fetched and stored. */
  refreshed: string[];
  /** Source id -> why it failed (its previous data is kept). */
  errors: Record<string, string>;
  /** True when no source needed fetching. */
  skipped: boolean;
  /** Sources left alone because their data is recent. */
  fresh: string[];
  /** Source id -> how its attempt went (ok/error, tries, milliseconds). */
  sources: Record<string, SourceAttempt>;
}

export interface ScoreSource {
  id: string;
  kind: SourceKind;
  /** The benchmark's own name for the model. */
  name: string;
  rating: number;
  /** 0..100 within that source. */
  percentile: number;
  confidence: number;
  weight: number;
}

export interface ScoreDetail {
  score: number;
  sources: ScoreSource[];
}

export interface CapabilitySource {
  id: string;
  benchmark: string;
  /** The benchmark's own name for the model. */
  name: string;
  rating: number;
  /** 0..100 within that source. */
  percentile: number;
  confidence: number;
  /** Evidence status of the matched row, as of now (OUTDATED when its date is older than OUTDATED_AFTER_DAYS). */
  status: EvidenceStatus;
  freshness: Freshness["state"];
  publishedAt: string | null;
  evidenceQuality: EvidenceQuality;
}

/** The measured evidence behind one capability of one model. Never built from a name or a vendor claim. */
export interface CapabilityEvidence {
  capability: Capability;
  /** Mean percentile (0..100) of the model in the sources of this capability that matched it confidently. */
  score: number;
  sources: CapabilitySource[];
  /** The best status among the sources used. */
  status: EvidenceStatus;
  /** True when every source behind the score is OUTDATED: the number is kept but should not be taken as current. */
  stale: boolean;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  ms <= 0 || signal.aborted
    ? Promise.resolve()
    : new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const t = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
      });

const empty = (): BenchmarkCache => ({ version: 2, sources: {}, lastAttempt: null });
const rowKey = (r: BenchmarkRecord): string => [r.sourceId, r.model, r.benchmark, r.evaluationConfig].join("\u0000");

export class BenchmarkStore {
  private cache: BenchmarkCache = empty();
  private indexes = new Map<string, SourceIndex>();
  private sortedRatings = new Map<string, number[]>();

  /** `seed`: a saved copy of public scores shipped with the app, used for each source that has no fetched data yet. */
  constructor(private readonly file: string | null, private readonly now: () => number = Date.now, seed?: string) {
    this.load();
    if (seed !== undefined) this.addSeed(seed);
  }

  static inDataDir(dataDir: string, now?: () => number, seed?: string): BenchmarkStore {
    return new BenchmarkStore(path.join(dataDir, "benchmarks", "cache.json"), now, seed);
  }

  /** So that a first start with no network still routes by scores. Fetched data always wins; the copy keeps its own date. */
  private addSeed(seed: string): void {
    try {
      const copy = migrateCache(JSON.parse(fs.readFileSync(seed, "utf-8")), this.now());
      if (copy === null) return;
      const missing = Object.entries(copy.sources).filter(([id]) => this.cache.sources[id] === undefined);
      if (missing.length === 0) return;
      this.cache.sources = { ...this.cache.sources, ...Object.fromEntries(missing) };
      this.cache.records = buildRecords(this.cache.sources, this.now());
    } catch { /* no saved copy: scores come with the first refresh */ }
  }

  private load(): void {
    if (this.file === null) return;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      const migrated = migrateCache(parsed, this.now());
      if (migrated !== null) {
        this.cache = { ...empty(), ...migrated };
        // A version 1 file is rewritten as version 2 once, so the migration happens one time.
        if (migrated.migratedFrom !== undefined) this.save();
      }
    } catch { /* no cache yet, or a torn file: start empty */ }
  }

  private save(): void {
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.cache));
      fs.renameSync(tmp, this.file);
    } catch { /* kept in memory */ }
  }

  data(): BenchmarkCache {
    return this.cache;
  }

  status() {
    const t = this.now();
    const sources = Object.values(this.cache.sources).map((s) => ({
      id: s.id,
      entries: s.entries.length,
      retrievedAt: s.retrievedAt,
      ...(s.publishedAt !== undefined ? { publishedAt: s.publishedAt } : {}),
      ageHours: Math.round(((t - s.retrievedAt) / 3_600_000) * 10) / 10,
      metric: s.metric,
      slice: s.slice,
      sourceUrl: s.sourceUrl,
    }));
    /* Every registered source, fetched or not, with how its last attempt went (source id -> ok/error). */
    const records = this.records();
    const byStatus: Record<string, number> = {};
    for (const r of records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const sourceStatus = SOURCES.map((d) => {
      const c = this.cache.sources[d.id];
      const a = this.cache.attempts?.[d.id];
      return {
        id: d.id,
        label: d.label,
        kind: d.kind,
        ok: a !== undefined ? a.ok : c !== undefined ? true : null,
        ...(a?.error !== undefined ? { error: a.error } : {}),
        ...(a !== undefined ? { attempts: a.attempts, at: a.at } : {}),
        entries: c?.entries.length ?? 0,
        ...(c !== undefined
          ? { ...(c.publishedAt !== undefined ? { publishedAt: c.publishedAt } : {}), ageHours: Math.round(((t - c.retrievedAt) / 3_600_000) * 10) / 10, metric: c.metric }
          : {}),
        capability: d.meta.capability,
        evidence: d.meta.status,
        evidenceQuality: d.meta.evidenceQuality,
        countsTowardOverall: d.meta.overall,
      };
    });
    const last = this.cache.lastAttempt;
    return {
      sources, sourceStatus, lastAttempt: last, nextRefreshAllowedAt: last !== null && last.ok ? last.at + MIN_REFRESH_MS : null,
      records: { total: records.length, byStatus },
      notIngested: NOT_INGESTED,
    };
  }

  /**
   * Fetches every source, each on its own: its own retries and timeouts, and a failure keeps that source's
   * previous data without touching the others. All sources share one total deadline. Throws nothing; the
   * result says what happened per source. Unless `force`, a source fetched successfully within
   * MIN_REFRESH_MS is left alone.
   */
  async refresh(fetchFn: FetchLike, opts: RefreshOptions = {}): Promise<RefreshResult> {
    const attempts = Math.max(1, opts.attempts ?? 2);
    const retryDelayMs = opts.retryDelayMs ?? 1500;
    const sourceTimeoutMs = opts.sourceTimeoutMs ?? 60_000;
    const requestTimeoutMs = opts.requestTimeoutMs ?? 20_000;
    const deadlineMs = opts.deadlineMs ?? 120_000;
    const fresh: string[] = [];
    const todo = SOURCES.filter((d) => {
      const c = this.cache.sources[d.id];
      const last = this.cache.attempts?.[d.id];
      // Left alone: fetched within the window, or tried and failed a moment ago (a failing source is not hammered; `force` goes anyway).
      const isFresh = opts.force !== true && (last?.ok === false
        ? this.now() - last.at < RETRY_AFTER_FAILURE_MS
        : c !== undefined && this.now() - c.retrievedAt < MIN_REFRESH_MS);
      if (isFresh) fresh.push(d.id);
      return !isFresh;
    });
    if (todo.length === 0) return { refreshed: [], errors: {}, skipped: true, fresh, sources: {} };

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    const deadlineText = "total deadline of " + Math.round(deadlineMs / 1000) + " s reached";
    const perSource: Record<string, SourceAttempt> = {};
    try {
      await Promise.all(todo.map(async (def) => {
        const t0 = performance.now();
        let error = "request failed";
        let n = 0;
        let ok = false;
        while (n < attempts && !ok) {
          n++;
          if (deadline.signal.aborted) {
            error = deadlineText;
            break;
          }
          const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(sourceTimeoutMs)]);
          try {
            const got = await def.fetch({ fetch: fetchFn, now: this.now(), signal, requestTimeoutMs });
            this.cache.sources[def.id] = got.meta !== undefined ? got : { ...got, meta: def.meta };
            ok = true;
          } catch (e) {
            error = deadline.signal.aborted ? deadlineText : (e as Error).message || "request failed";
            if (n < attempts && !deadline.signal.aborted) await sleep(retryDelayMs * n, deadline.signal);
          }
        }
        perSource[def.id] = { ok, at: this.now(), attempts: n, ms: Math.round(performance.now() - t0), ...(ok ? {} : { error }) };
      }));
    } finally {
      clearTimeout(timer);
      deadline.abort();
    }
    const refreshed = todo.filter((d) => perSource[d.id]?.ok === true).map((d) => d.id);
    const errors: Record<string, string> = {};
    for (const d of todo) if (perSource[d.id]?.ok !== true) errors[d.id] = perSource[d.id]?.error ?? "request failed";
    this.cache.attempts = { ...(this.cache.attempts ?? {}), ...perSource };
    this.cache.lastAttempt = { at: this.now(), ok: Object.keys(errors).length === 0, errors, sources: perSource };
    this.cache.version = 2;
    this.cache.records = buildRecords(this.cache.sources, this.now());
    this.indexes.clear();
    this.sortedRatings.clear();
    this.save();
    return { refreshed, errors, skipped: false, fresh, sources: perSource };
  }

  private index(src: BenchmarkSource): SourceIndex {
    let i = this.indexes.get(src.id);
    if (i === undefined) {
      i = new SourceIndex(src);
      this.indexes.set(src.id, i);
    }
    return i;
  }

  /**
   * Every normalised record (public sources and internal runs), with freshness and status evaluated as of now: a row fetched long
   * ago reads OUTDATED without needing a refresh.
   */
  records(): BenchmarkRecord[] {
    const t = this.now();
    const pub = this.cache.records ?? buildRecords(this.cache.sources, t);
    return [...pub, ...(this.cache.internal ?? [])].map((r) => reage(r, t));
  }

  /** Stores internal-benchmark records (graded by tests, see internal.ts). A record with the same source/model/benchmark/config is replaced. */
  addInternalRecords(recs: readonly BenchmarkRecord[]): void {
    const by = new Map((this.cache.internal ?? []).map((r) => [rowKey(r), r] as const));
    for (const r of recs) by.set(rowKey(r), r);
    this.cache.internal = [...by.values()];
    this.cache.version = 2;
    this.save();
  }

  private isOverall(sourceId: string): boolean {
    const s = this.cache.sources[sourceId];
    return s === undefined ? true : metaFor(s).overall;
  }

  /** The benchmark rows for a harness model id, one per source that has it confidently. */
  matches(modelId: string, threshold = THRESHOLD): MatchResult[] {
    return Object.values(this.cache.sources).flatMap((s) => {
      const m = this.index(s).match(modelId, threshold);
      return m === null ? [] : [m];
    });
  }

  private percentile(m: MatchResult): number {
    let sorted = this.sortedRatings.get(m.sourceId);
    if (sorted === undefined) {
      sorted = this.cache.sources[m.sourceId]!.entries.map((e) => e.rating).sort((a, b) => a - b);
      this.sortedRatings.set(m.sourceId, sorted);
    }
    if (sorted.length < 2) return 50;
    const below = sorted.filter((r) => r < m.rating).length;
    return Math.min(100, Math.max(0, (below / (sorted.length - 1)) * 100));
  }

  /**
   * The score and where it came from: the mean of the model's percentile in every source that matched it
   * confidently (match.ts rules, `threshold`). Percentile = the share of that source's listed models this one
   * out-rates. Plain mean, except that `task: "coding"` counts coding sources (kind "coding") CODING_WEIGHT
   * times. Null when no source matched.
   */
  scoreDetail(modelId: string, opts: { threshold?: number; task?: "coding" | "general" } = {}): ScoreDetail | null {
    // Only the sources the thresholds were calibrated on count here (meta.overall); later sources feed capabilityScores.
    const ms = this.matches(modelId, opts.threshold ?? THRESHOLD).filter((m) => this.isOverall(m.sourceId));
    if (ms.length === 0) return null;
    const rows: ScoreSource[] = ms.map((m) => {
      const kind: SourceKind = this.cache.sources[m.sourceId]?.kind ?? SOURCES.find((d) => d.id === m.sourceId)?.kind ?? "general";
      return {
        id: m.sourceId,
        kind,
        name: m.name,
        rating: m.rating,
        percentile: Math.round(this.percentile(m) * 10) / 10,
        confidence: m.confidence,
        weight: opts.task === "coding" && kind === "coding" ? CODING_WEIGHT : 1,
      };
    });
    const w = rows.reduce((a, r) => a + r.weight, 0);
    const mean = rows.reduce((a, r) => a + r.weight * r.percentile, 0) / w;
    return { score: Math.round(Math.min(100, Math.max(0, mean)) * 10) / 10, sources: rows };
  }

  /**
   * Per-capability measured evidence for a model id: for each capability a public leaderboard measures, the mean percentile of the
   * model in that capability's sources that matched it confidently. A capability with no matching source is simply absent (unmeasured):
   * it is never filled from the overall score, a name or a vendor claim. Popularity and general aggregates are never used here.
   * Sources whose row is OUTDATED are used only when no current source exists, and then `stale` is true.
   */
  capabilityScores(modelId: string, opts: { threshold?: number } = {}): Partial<Record<Capability, CapabilityEvidence>> {
    const t = this.now();
    const byCap = new Map<Capability, CapabilitySource[]>();
    for (const m of this.matches(modelId, opts.threshold ?? THRESHOLD)) {
      const src = this.cache.sources[m.sourceId];
      if (src === undefined) continue;
      const meta = metaFor(src);
      const cap = scoredCapability(meta.capability);
      if (cap === null) continue;
      // The matched row's own date (the newest of the effort variants averaged), else the source's.
      const names = m.variants > 1 ? m.name.split(" | ") : [m.name];
      const dates = src.entries.filter((e) => names.includes(e.name)).map((e) => e.detail?.publishedAt ?? src.publishedAt).filter((d): d is string => typeof d === "string").sort();
      const published = dates.at(-1) ?? src.publishedAt ?? null;
      const f = freshnessOf(published, src.retrievedAt, t);
      const row: CapabilitySource = {
        id: m.sourceId, benchmark: meta.benchmarkName, name: m.name, rating: m.rating,
        percentile: Math.round(this.percentile(m) * 10) / 10, confidence: m.confidence,
        status: effectiveStatus(meta.status, f), freshness: f.state, publishedAt: published, evidenceQuality: meta.evidenceQuality,
      };
      byCap.set(cap, [...(byCap.get(cap) ?? []), row]);
    }
    const out: Partial<Record<Capability, CapabilityEvidence>> = {};
    for (const cap of CAPABILITIES) {
      const all = byCap.get(cap);
      if (all === undefined) continue;
      const current = all.filter((s) => s.status !== "OUTDATED" && s.status !== "UNKNOWN");
      const used = current.length > 0 ? current : all;
      const mean = used.reduce((a, s) => a + s.percentile, 0) / used.length;
      out[cap] = { capability: cap, score: Math.round(Math.min(100, Math.max(0, mean)) * 10) / 10, sources: used, status: bestStatus(used.map((s) => s.status)), stale: current.length === 0 };
    }
    return out;
  }

  /** 0..100 (see scoreDetail), or null when unmatched. */
  scoreFor(modelId: string, threshold = THRESHOLD): number | null {
    return this.scoreDetail(modelId, { threshold })?.score ?? null;
  }
}

/** The shipped copy of openly licensed scores (scripts/benchmarks-snapshot.mjs writes it). */
export const SNAPSHOT_FILE = fileURLToPath(new URL("./snapshot.json", import.meta.url));

/* A default store for callers with no handle on the context (the routes set it to the server's data dir). */
const stores = new Map<string, BenchmarkStore>();
let defaultDir: string | null = null;

export function benchmarkStoreFor(dataDir: string): BenchmarkStore {
  let s = stores.get(dataDir);
  if (s === undefined) {
    // Tests start with no scores unless they ask for them.
    s = BenchmarkStore.inDataDir(dataDir, undefined, process.env.VITEST === undefined ? SNAPSHOT_FILE : undefined);
    stores.set(dataDir, s);
  }
  return s;
}

export function setDefaultBenchmarkDataDir(dataDir: string): void {
  defaultDir = dataDir;
}

/** A model's normalised benchmark score 0..100, or null when there is no cached data or no confident name match. */
export function scoreFor(modelId: string): number | null {
  return benchmarkStoreFor(defaultDir ?? defaultDataDir()).scoreFor(modelId);
}

/** The score with the sources that contributed ({id, rating, percentile, confidence, ...}), or null. */
export function scoreDetail(modelId: string, opts: { task?: "coding" | "general" } = {}): ScoreDetail | null {
  return benchmarkStoreFor(defaultDir ?? defaultDataDir()).scoreDetail(modelId, opts);
}
