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
}

export type SourceKind = "general" | "coding";

/** What happened to one source in the last refresh. */
export interface SourceAttempt {
  ok: boolean;
  at: number;
  attempts: number;
  ms: number;
  error?: string;
}

export interface BenchmarkCache {
  version: 1;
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
