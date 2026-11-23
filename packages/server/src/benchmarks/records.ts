/**
 * The typed benchmark RECORD: one normalised row per (source, model), with where it came from, when, how it was
 * measured and how far it can be trusted. Derived from the cache's sources (store.ts) and from internal runs
 * (internal.ts); persisted next to them in `cache.json` (cache version 2) and rebuilt on every refresh.
 *
 * EVIDENCE STATUS (what a reader may conclude from the number):
 *   VERIFIED   measured by a neutral evaluator that publishes the raw rows we read, with a uniform setup per row, or measured by
 *              this harness itself and graded by running tests/diffs (never by the model). Fresh.
 *   REPORTED   a number somebody states: a self-submitted leaderboard row, a third party relaying another evaluator's number, or a
 *              provider-declared property (context window). Not reproduced here.
 *   ESTIMATED  derived by this harness from other evidence (interpolation, catalog data). Never counts as measured.
 *   UNKNOWN    no usable evidence, or a source whose provenance is not registered.
 *   OUTDATED   was VERIFIED or REPORTED, but its publication (or retrieval, when the source gives no date) is older than
 *              OUTDATED_AFTER_DAYS. Kept for history; excluded from fresh classification.
 *
 * Popularity (token share on OpenRouter rankings, votes) is NOT capability: a source whose capability is "popularity" is never
 * turned into a scored record (see `scoredCapability`).
 */
import { z } from "zod";
import { SOURCES } from "./sources.js";
import { CAPABILITY_IDS, type BenchmarkCache, type BenchmarkSource, type BenchmarkSourceMeta, type Capability, type EvidenceStatus, type SourceCapability } from "./types.js";

export const EVIDENCE_STATUSES = ["VERIFIED", "REPORTED", "ESTIMATED", "UNKNOWN", "OUTDATED"] as const satisfies readonly EvidenceStatus[];
export const CAPABILITIES = CAPABILITY_IDS;
export const EVIDENCE_QUALITIES = ["primary-uniform", "primary", "secondary-relay", "declared", "internal-graded"] as const;

/** A fresh row older than this many days (by publication date, else retrieval date) is OUTDATED. */
export const OUTDATED_AFTER_DAYS = 180;
/** Freshness bands for display: fresh up to, aging up to OUTDATED_AFTER_DAYS, stale beyond. */
export const FRESH_UNTIL_DAYS = 90;
const DAY = 86_400_000;

export const FreshnessSchema = z.object({
  ageDays: z.number().nullable(),
  state: z.enum(["fresh", "aging", "stale", "unknown"]),
  /** What the age counts from: the source's own publication date, or the day we retrieved it (the source gives no date). */
  basis: z.enum(["published", "retrieved"]),
});
export type Freshness = z.infer<typeof FreshnessSchema>;

export const BenchmarkRecordSchema = z.object({
  /** The model's name exactly as the source lists it. */
  model: z.string().min(1),
  provider: z.string().min(1),
  providerBasis: z.enum(["source", "inferred", "unknown"]),
  benchmark: z.string().min(1),
  benchmarkVersion: z.string().nullable(),
  metric: z.string().min(1),
  score: z.number().finite(),
  sourceId: z.string().min(1),
  sourceUrl: z.string().min(1),
  /** ISO date (YYYY-MM-DD or full timestamp) the source published this result, null when it states none. */
  publishedAt: z.string().nullable(),
  /** ISO timestamp this harness retrieved it. */
  retrievedAt: z.string().min(1),
  /** How the number was produced: scaffold, effort, filters, mode. */
  evaluationConfig: z.string(),
  evidenceQuality: z.enum(EVIDENCE_QUALITIES),
  freshness: FreshnessSchema,
  status: z.enum(EVIDENCE_STATUSES),
  /** The status before ageing turned it OUTDATED; equal to `status` otherwise. */
  statusBeforeAging: z.enum(EVIDENCE_STATUSES),
  capability: z.enum([...CAPABILITIES, "general", "popularity"] as [string, ...string[]]),
  rank: z.number().optional(),
});
export type BenchmarkRecord = z.infer<typeof BenchmarkRecordSchema>;

/** Capabilities a public leaderboard can measure directly; "reliability" comes from this harness's own outcomes. */
export const isCapability = (c: SourceCapability | string): c is Capability => (CAPABILITIES as readonly string[]).includes(c);
/** The capability a record scores, or null for general aggregates and popularity (which never feed a per-capability level). */
export const scoredCapability = (c: SourceCapability | string): Capability | null => (isCapability(c) ? c : null);

const iso = (ms: number): string => new Date(ms).toISOString();

export function freshnessOf(publishedAt: string | null, retrievedAtMs: number, now: number): Freshness {
  const pub = publishedAt !== null ? Date.parse(publishedAt) : NaN;
  const basis = Number.isFinite(pub) ? "published" : "retrieved";
  const from = Number.isFinite(pub) ? pub : retrievedAtMs;
  if (!Number.isFinite(from)) return { ageDays: null, state: "unknown", basis };
  const ageDays = Math.max(0, Math.round(((now - from) / DAY) * 10) / 10);
  return { ageDays, state: ageDays <= FRESH_UNTIL_DAYS ? "fresh" : ageDays <= OUTDATED_AFTER_DAYS ? "aging" : "stale", basis };
}

/** A status after ageing: VERIFIED and REPORTED older than OUTDATED_AFTER_DAYS read as OUTDATED. Others are unchanged. */
export function effectiveStatus(status: EvidenceStatus, f: Freshness): EvidenceStatus {
  if ((status === "VERIFIED" || status === "REPORTED") && f.state === "stale") return "OUTDATED";
  return status;
}

/** Re-evaluates freshness and status as of `now` (a record fetched months ago turns OUTDATED without a refresh). */
export function reage(rec: BenchmarkRecord, now: number): BenchmarkRecord {
  const f = freshnessOf(rec.publishedAt, Date.parse(rec.retrievedAt), now);
  return { ...rec, freshness: f, status: effectiveStatus(rec.statusBeforeAging, f) };
}

/** Best status of several, for "how well measured is this capability": VERIFIED > REPORTED > ESTIMATED > OUTDATED > UNKNOWN. */
const STATUS_RANK: Record<EvidenceStatus, number> = { VERIFIED: 4, REPORTED: 3, ESTIMATED: 2, OUTDATED: 1, UNKNOWN: 0 };
export function bestStatus(statuses: readonly EvidenceStatus[]): EvidenceStatus {
  return statuses.reduce<EvidenceStatus>((a, b) => (STATUS_RANK[b] > STATUS_RANK[a] ? b : a), "UNKNOWN");
}

/**
 * Provider attribution for a row whose source gives no organization. Metadata only: it never decides a level.
 * Ordered, first hit wins; matches whole name tokens at the start of the name.
 */
const PROVIDER_PREFIXES: ReadonlyArray<[RegExp, string]> = [
  [/^(claude)\b/, "Anthropic"], [/^(gpt|o[1-9]|chatgpt|codex)\b/, "OpenAI"], [/^(gemini|gemma)\b/, "Google"], [/^(llama)\b/, "Meta"],
  [/^(qwen|qwq)\b/, "Alibaba"], [/^(deepseek)\b/, "DeepSeek"], [/^(mistral|mixtral|magistral|codestral|devstral|ministral)\b/, "Mistral"],
  [/^(grok)\b/, "xAI"], [/^(kimi)\b/, "Moonshot"], [/^(glm)\b/, "Zhipu"], [/^(minimax)\b/, "MiniMax"], [/^(command)\b/, "Cohere"], [/^(phi)\b/, "Microsoft"],
];
export function providerOf(name: string, organization?: string): { provider: string; basis: BenchmarkRecord["providerBasis"] } {
  if (organization !== undefined && organization.trim() !== "") return { provider: organization.trim(), basis: "source" };
  const slash = /^([a-z0-9-]+)\//i.exec(name);
  if (slash !== null) return { provider: slash[1]!, basis: "source" };
  const n = name.toLowerCase().replace(/^[^a-z0-9]+/, "");
  for (const [re, p] of PROVIDER_PREFIXES) if (re.test(n)) return { provider: p, basis: "inferred" };
  return { provider: "unknown", basis: "unknown" };
}

/** Provenance for a source id that has no registered meta (a hand-edited cache or a source removed since): UNKNOWN, never trusted. */
export const UNKNOWN_META = (id: string): BenchmarkSourceMeta => ({
  benchmarkName: id, capability: "general", status: "UNKNOWN", evidenceQuality: "primary", evaluationConfig: "provenance not registered", overall: false,
});

export function metaFor(src: BenchmarkSource): BenchmarkSourceMeta {
  return src.meta ?? SOURCES.find((d) => d.id === src.id)?.meta ?? UNKNOWN_META(src.id);
}

/** The records of one source. Popularity sources produce none: usage is not capability. */
export function recordsFromSource(src: BenchmarkSource, now: number): BenchmarkRecord[] {
  const meta = metaFor(src);
  if (meta.capability === "popularity") return [];
  const retrievedAt = iso(src.retrievedAt);
  const out: BenchmarkRecord[] = [];
  for (const e of src.entries) {
    if (!Number.isFinite(e.rating)) continue;
    const published = e.detail?.publishedAt ?? src.publishedAt ?? null;
    const f = freshnessOf(published, src.retrievedAt, now);
    const base = e.detail?.status ?? meta.status;
    const { provider, basis } = providerOf(e.name, e.organization);
    out.push({
      model: e.name, provider, providerBasis: basis,
      benchmark: meta.benchmarkName, benchmarkVersion: meta.benchmarkVersion ?? null,
      metric: src.metric, score: e.rating, sourceId: src.id, sourceUrl: src.sourceUrl,
      publishedAt: published, retrievedAt,
      evaluationConfig: [meta.evaluationConfig, e.detail?.evaluationConfig].filter((x): x is string => typeof x === "string" && x !== "").join("; "),
      evidenceQuality: meta.evidenceQuality, freshness: f, status: effectiveStatus(base, f), statusBeforeAging: base,
      capability: meta.capability, ...(e.rank !== undefined ? { rank: e.rank } : {}),
    });
  }
  return out;
}

export function buildRecords(sources: Record<string, BenchmarkSource>, now: number): BenchmarkRecord[] {
  return Object.values(sources).flatMap((s) => recordsFromSource(s, now));
}

/**
 * Cache migration. Version 1 files (no meta, no records) are read once: every source gets the provenance registered for its id
 * (an id that is not registered becomes UNKNOWN), and the records are built. Nothing is dropped; the old fields stay as they were.
 * A torn or foreign file returns null (the store starts empty, as before).
 */
export function migrateCache(raw: unknown, now: number): BenchmarkCache | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Partial<BenchmarkCache>;
  if ((c.version !== 1 && c.version !== 2) || typeof c.sources !== "object" || c.sources === null) return null;
  const sources: Record<string, BenchmarkSource> = {};
  for (const [id, s] of Object.entries(c.sources)) {
    if (s === null || typeof s !== "object" || !Array.isArray((s as BenchmarkSource).entries)) continue;
    const src = s as BenchmarkSource;
    sources[id] = src.meta !== undefined ? src : { ...src, meta: SOURCES.find((d) => d.id === id)?.meta ?? UNKNOWN_META(id) };
  }
  const out: BenchmarkCache = { ...(c as BenchmarkCache), version: 2, sources, lastAttempt: c.lastAttempt ?? null, records: buildRecords(sources, now) };
  if (c.version === 1) out.migratedFrom = 1;
  return out;
}
