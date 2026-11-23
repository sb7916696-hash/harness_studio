/** Shapes of the benchmark cache: numeric scores and ids only, with where and when they came from. */

/** A fetch like the global one, narrowed to what the sources use (tests pass a fake). */
export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface BenchmarkEntry {
  /** The model's name exactly as the source lists it (an id, not prose). */
  name: string;
  organization?: string;
  /** The source's own metric, under its own name (see BenchmarkSource.metric). */
  rating: number;
  ratingLower?: number;
  ratingUpper?: number;
  votes?: number;
  rank?: number;
  /** Per-row facts a source states about this one result (the rest come from the source's BenchmarkSourceMeta). */
  detail?: EntryDetail;
}

/** What a source says about one row beyond its score: the date, the scaffold/effort it was run with, and any protocol flags. */
export interface EntryDetail {
  publishedAt?: string;
  /** Free text: agent scaffold, reasoning effort, flags. */
  evaluationConfig?: string;
  /** Overrides the source's evidence status for this row (e.g. a run that did not follow the evaluation protocol). */
  status?: EvidenceStatus;
}

export interface BenchmarkSource {
  id: string;
  /** The URL the rows were read from (first page). */
  sourceUrl: string;
  /** The public page of the dataset. */
  datasetUrl: string;
  retrievedAt: number;
  /** The source's own publish date for this snapshot, when it gives one. */
  publishedAt?: string;
  /** The source's own metric name: what `rating` means. */
  metric: string;
  /** The source's own field names for what was stored. */
  fields: string[];
  /** Which slice of the source this is (its config / category). */
  slice: string;
  /** "coding" sources can count for more when the task is coding (see store.scoreDetail). Missing: general. */
  kind?: SourceKind;
  entries: BenchmarkEntry[];
  /** Added in cache version 2 (migrated from the source registry for older files). */
  meta?: BenchmarkSourceMeta;
}

export type SourceKind = "general" | "coding";

/** See records.ts for what each status means. Declared here so the cache types need no import cycle. */
export type EvidenceStatus = "VERIFIED" | "REPORTED" | "ESTIMATED" | "UNKNOWN" | "OUTDATED";
/** The separately measured capabilities. A model may be HIGH at coding and MEDIUM at browser tasks. */
export const CAPABILITY_IDS = ["coding", "reasoning", "tool-calling", "browser", "research", "long-context", "reliability"] as const;
export type Capability = (typeof CAPABILITY_IDS)[number];
/** "general" feeds only the overall score; "popularity" is usage, never capability, and feeds nothing. */
export type SourceCapability = Capability | "general" | "popularity";

/** How a source's numbers came to be: this is what the evidence STATUS and quality are derived from. */
export interface BenchmarkSourceMeta {
  benchmarkName: string;
  benchmarkVersion?: string;
  capability: SourceCapability;
  /** Status of a fresh row from this source (before OUTDATED is applied by age, or a row's own override). */
  status: EvidenceStatus;
  evidenceQuality: EvidenceQuality;
  /** How the source's numbers were produced: scaffold, categories, filters. */
  evaluationConfig: string;
  /** Whether the row counts toward the overall (calibrated) score. False for sources added after the calibration. */
  overall: boolean;
}

/**
 * primary-uniform  a neutral evaluator ran every model the same way and publishes raw machine-readable rows
 * primary          a neutral evaluator publishes rows, but the setups differ per row (agent scaffold, effort)
 * secondary-relay  a third party republishes another evaluator's numbers (provenance is one step removed)
 * declared         a provider/gateway states a property (context window, tool support): not measured quality
 * internal-graded  measured by this harness on isolated task repos, graded by tests, not by the model
 */
export type EvidenceQuality = "primary-uniform" | "primary" | "secondary-relay" | "declared" | "internal-graded";

/** What happened to one source in the last refresh. */
export interface SourceAttempt {
  ok: boolean;
  at: number;
  attempts: number;
  ms: number;
  error?: string;
}

export interface BenchmarkCache {
  version: 1 | 2;
  /** Cache version 2: one normalised record per (source, model) row; rebuilt on every refresh and on migration. */
  records?: import("./records.js").BenchmarkRecord[];
  /** Records of internal runs (internal.ts), kept across refreshes: a refresh only replaces the public ones. */
  internal?: import("./records.js").BenchmarkRecord[];
  /** Set when the file was migrated from an older version. */
  migratedFrom?: number;
  sources: Record<string, BenchmarkSource>;
  /** The last refresh attempt, whether or not it worked. */
  lastAttempt: { at: number; ok: boolean; errors: Record<string, string>; sources?: Record<string, SourceAttempt> } | null;
  /** Per source: the last attempt, kept across refreshes (a source skipped as fresh keeps its old entry). */
  attempts?: Record<string, SourceAttempt>;
}

export interface MatchResult {
  /** The benchmark's own name for the model. */
  name: string;
  sourceId: string;
  /** 0..1. Exact name 1, date stripped 0.95, other noise stripped 0.9, averaged variants minus 0.1. */
  confidence: number;
  rating: number;
  /** How many of the source's entries were averaged (more than one for effort variants). */
  variants: number;
  how: string;
}
