/**
 * Five-level model/app classification (the user's spec, "PART 9 - MODEL QUALITY LEVELS"):
 *
 *   LOW < MEDIUM < HIGH < MAX < EXTRA
 *
 * This is a HARNESS-SIDE classification. The trained routing model (vci_brain) still sees only the
 * three wire tiers strong | balanced | fast (openclaw/policy.ts WireCandidate), so every level is mapped
 * down with `levelToWire` when candidates are sent to the brain. Do not widen the wire format.
 *
 * Levels come from signals, never from marketing names or provider reputation:
 *   1. a manual override (the user's own say-so);
 *   2. a benchmark score 0..100 for the model, when a scorer is plugged in (`BenchmarkScorer`);
 *   3. otherwise an ESTIMATE from catalog data: the catalog's legacy tier (model-pool.ts `tierOf`, a
 *      name heuristic that exists today), then context window, price and local/free as adjustments.
 * An estimate is capped at HIGH: MAX and EXTRA need measured evidence ("unknown benchmark evidence must
 * not be treated as a verified high tier").
 *
 * Everything the user may want to rename or recalibrate is in LEVEL_TABLE and the constants below.
 */
import type { Capability } from "../benchmarks/types.js";
import { CAPABILITY_IDS } from "../benchmarks/types.js";
import type { Tier } from "../model-pool.js";
import type { Difficulty } from "./rate.js";

export type Level = "low" | "medium" | "high" | "max" | "extra";

/**
 * THE one table. Rename a level here (id and label) or move a threshold; nothing else holds a copy.
 * `minScore`: the lowest benchmark score (0..100) that reaches the level.
 * `wire`: the tier the brain sees for this level (unchanged: low = fast, medium = balanced, high/max/extra = strong).
 *
 * The thresholds were calibrated on 2026-12-10 by `npx tsx scripts/calibrate_levels.ts`: a refresh of every public
 * leaderboard, then the score distribution of the models in the live provider catalog that matched confidently in at
 * least two overall sources. 115 distinct models (aliases of one model collapsed), min 16.3, P25 57.5, median 74.1,
 * P75 86.7, P80 89.5, P95 97.1, max 99.6. Each threshold is the LEVEL_BAND_CUTS quantile of that sample, rounded down:
 * P25 -> 57 (MEDIUM), P55 -> 76 (HIGH), P80 -> 89 (MAX), P95 -> 97 (EXTRA).
 * The earlier 0/34/56/71/82 came from a 28-model sample (2026-11-16) in which lmarena had timed out; on the real
 * catalog it put a third of all models at EXTRA, against the top-5% the bands describe, so it was replaced.
 * Re-run the script after a refresh and move the numbers here if the distribution shifts.
 */
export const LEVEL_TABLE: ReadonlyArray<{ id: Level; label: string; minScore: number; wire: Tier }> = [
  { id: "low", label: "LOW", minScore: 0, wire: "fast" },
  { id: "medium", label: "MEDIUM", minScore: 57, wire: "balanced" },
  { id: "high", label: "HIGH", minScore: 76, wire: "strong" },
  { id: "max", label: "MAX", minScore: 89, wire: "strong" },
  { id: "extra", label: "EXTRA", minScore: 97, wire: "strong" },
];

export const LEVELS: readonly Level[] = LEVEL_TABLE.map((l) => l.id);

/**
 * How the thresholds are derived (scripts/calibrate_levels.ts): the benchmark score is already a 0..100 PERCENTILE
 * within each public leaderboard, so a level is a band of the score distribution of real models that matched in at
 * least two sources. Each entry is the share of that sample that falls BELOW the level's lower edge:
 * LOW = the bottom 25%, MEDIUM the next 30%, HIGH the next 25%, MAX the next 15%, EXTRA the top 5%.
 */
export const LEVEL_BAND_CUTS: ReadonlyArray<{ id: Level; below: number }> = [
  { id: "low", below: 0 },
  { id: "medium", below: 0.25 },
  { id: "high", below: 0.55 },
  { id: "max", below: 0.8 },
  { id: "extra", below: 0.95 },
];
/** Fewest matched models (each in at least two sources) for which the bands may replace the old thresholds. */
export const MIN_CALIBRATION_SAMPLE = 25;

/** The score at a quantile (0..1) of a sorted-or-not sample, linear between neighbours. Null for an empty sample. */
export function quantile(scores: readonly number[], q: number): number | null {
  if (scores.length === 0) return null;
  const s = [...scores].sort((a, b) => a - b);
  const pos = Math.max(0, Math.min(1, q)) * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Proposed `minScore` per level: the LEVEL_BAND_CUTS quantiles of the sample, rounded down to whole points (LOW stays 0). */
export function proposeThresholds(scores: readonly number[]): Record<Level, number> | null {
  if (scores.length === 0) return null;
  const out = {} as Record<Level, number>;
  for (const c of LEVEL_BAND_CUTS) out[c.id] = c.below === 0 ? 0 : Math.floor(quantile(scores, c.below)!);
  return out;
}

/** The legacy three-tier catalog value, as a starting level when nothing measured exists. */
const LEGACY_START: Record<Tier, Level> = { fast: "low", balanced: "medium", strong: "high" };
/** Estimates never go above this level. */
const ESTIMATE_CEILING: Level = "high";
/** Context window (tokens) below which a model cannot do repository-sized work: [limit, highest level allowed]. */
const CONTEXT_CAPS: ReadonlyArray<[number, Level]> = [[8_000, "low"], [32_000, "medium"]];
/** Input price in USD per million tokens: at or above RAISE_AT the model is at least HIGH; at or below CAP_AT (and above 0) at most MEDIUM. */
const PRICE_RAISE_AT = 5;
const PRICE_CAP_AT = 0.25;

export const levelIndex = (l: Level): number => LEVELS.indexOf(l);
export const compareLevels = (a: Level, b: Level): number => levelIndex(a) - levelIndex(b);
export const isLevel = (v: unknown): v is Level => typeof v === "string" && (LEVELS as readonly string[]).includes(v);
export const levelLabel = (l: Level): string => LEVEL_TABLE.find((x) => x.id === l)!.label;
/** The three-tier value the trained brain understands. */
export const levelToWire = (l: Level): Tier => LEVEL_TABLE.find((x) => x.id === l)!.wire;
/** The strongest of some levels, or null for none. */
export function strongestLevel(levels: Level[]): Level | null {
  return levels.length === 0 ? null : levels.reduce((a, b) => (compareLevels(b, a) > 0 ? b : a));
}

/**
 * THE fit table: how well a model of each level suits a task rated easy / medium / hard (rate.ts). Router ranking
 * (router.ts, models.ts) adds this to every candidate's score; nothing else holds a copy. Higher is better.
 *
 *   easy   prefers LOW, then MEDIUM: cheaper and faster, and a strong model's allowance is not burned on a typo.
 *          HIGH and above are pushed down, EXTRA the furthest.
 *   medium prefers MEDIUM, then HIGH; LOW is workable, MAX/EXTRA are kept for harder work.
 *   hard   needs HIGH, MAX or EXTRA first (30 or more); MEDIUM is a distant fallback (15), LOW last (0).
 *          Among the strong levels the higher one is better.
 *
 * With only estimates (no benchmark data) a model is LOW, MEDIUM or HIGH, and the numbers for those three match the
 * old three-tier table (fast/balanced/strong), except medium work now rates HIGH 22 instead of 15 ("medium prefers
 * MEDIUM/HIGH"). Unknown evidence never reaches MAX or EXTRA (deriveLevel caps an estimate at HIGH).
 */
export const LEVEL_FIT: Readonly<Record<Difficulty, Readonly<Record<Level, number>>>> = {
  easy: { low: 30, medium: 15, high: 0, max: -5, extra: -10 },
  medium: { low: 10, medium: 30, high: 22, max: 10, extra: 4 },
  hard: { low: 0, medium: 15, high: 30, max: 34, extra: 38 },
};
export const fitFor = (task: Difficulty, level: Level): number => LEVEL_FIT[task][level];

/**
 * For hard work the public benchmark score itself counts as well as the level: half a point for each point above the middle,
 * so a clearly stronger measured model is not passed over for a quicker way in. Easy and medium work is ranked by level.
 */
export const qualityPoints = (task: Difficulty, score: number | null): number => (task === "hard" && score !== null ? Math.max(0, Math.round((score - 50) / 2)) : 0);

/** A direct model answers fast and calls tools natively: worth much for quick work, less where quality decides. */
export const directPoints = (task: Difficulty): number => (task === "hard" ? 10 : 20);

/** A score 0..100 for a model id, or null when none is known. Benchmarks plug in here. */
export type BenchmarkScorer = (modelId: string) => number | null;
/** A manual level for a model, by its pool key or model id, or null for none. */
export type LevelOverride = (key: string, modelId: string) => Level | null;

export interface LevelSignals {
  /** The pool key (agent/model) when there is one: the override is looked up by it first. */
  key?: string;
  modelId: string;
  /** The catalog's legacy tier (name heuristic). Missing: balanced. */
  legacyTier?: Tier | null;
  contextWindow?: number | null;
  /** Input price, USD per million tokens, when the catalog states one. */
  priceInPerM?: number | null;
  local?: boolean;
  free?: boolean;
}

/**
 * NAME ANALYSIS: the generic, data-driven cue table used only when a model has no benchmark score and no override. It reads the
 * size / tier words in a model's own name (never a vendor list) and the version number as an ordering inside one family.
 * Everything it produces is an ESTIMATE (capped at HIGH by deriveLevel), never MAX or EXTRA, and an unknown name gives no level at all:
 * it stays at the catalog default and is flagged `unmeasured`. Edit the words here; nothing else holds a copy.
 *
 *   low     small / fast / cheap tiers
 *   medium  the standard, base or chat tier
 *   high    the large / pro / reasoning tier
 * Conflicts: a low word with a high word (flash + thinking) is MEDIUM; a medium word with a high word (sonnet + thinking) is HIGH.
 */
export const NAME_CUES: Readonly<Record<"low" | "medium" | "high", readonly string[]>> = {
  low: ["nano", "mini", "lite", "flash", "haiku", "small", "fast", "turbo", "instant", "air", "tiny", "lightning", "light", "micro"],
  medium: ["sonnet", "base", "standard", "chat", "medium", "plus", "instruct"],
  high: ["pro", "opus", "ultra", "max", "reasoner", "thinking", "deep", "large", "reasoning", "r1"],
};
/** The o-series naming (`o1`, `o3`, `o4`): a bare letter and a digit is the reasoning tier. */
const O_SERIES = /^o[1-9]$/;
/** Words that say nothing about the family (a version label, a channel, a price class). */
const FAMILY_NOISE = new Set(["preview", "latest", "exp", "experimental", "beta", "free", "default", "auto", "instruct", "it", "hf", "gguf", "q4", "q8"]);

export interface NameAnalysis {
  /** The level the words give, or null when no word of the table is in the name. */
  level: "low" | "medium" | "high" | null;
  /** The family: the words of the name that are neither a tier cue, a version nor noise (`claude`, `gemini`, `gpt`). */
  family: string;
  /** The version number in the name (`5.5` for "opus-5.5" or "opus-5-5"), or null. Dates and sizes are not versions. */
  version: number | null;
  reasons: string[];
}

function nameTokens(raw: string): string[] {
  return raw.toLowerCase().replace(/^.*\//, "").split(/[^a-z0-9.]+/).map((t) => t.replace(/^\.+|\.+$/g, "")).filter((t) => t !== "");
}

/** The version in a model name: "4.5", "5-5" (two small numbers in a row), "3": never a date, a size (70b) or a context length. */
function versionOf(tokens: string[]): number | null {
  const nums: Array<{ i: number; v: string }> = [];
  tokens.forEach((t, i) => {
    const m = /^(\d{1,2}(?:\.\d{1,2})?)$/.exec(t);
    if (m !== null) nums.push({ i, v: m[1]! });
    // "gpt5", "sonnet4": letters then digits
    const glued = /^[a-z]+(\d{1,2}(?:\.\d{1,2})?)$/.exec(t);
    if (glued !== null && !O_SERIES.test(t)) nums.push({ i, v: glued[1]! });
  });
  const first = nums[0];
  if (first === undefined) return null;
  const next = nums[1];
  // "4-5" is 4.5 when the two numbers are neighbours and the first has no dot.
  if (next !== undefined && next.i === first.i + 1 && !first.v.includes(".") && !next.v.includes(".") && Number(next.v) <= 9) return Number(first.v + "." + next.v);
  return Number(first.v);
}

export function analyzeModelName(modelId: string, label = ""): NameAnalysis {
  const tokens = nameTokens(modelId + " " + label);
  const hits = { low: new Set<string>(), medium: new Set<string>(), high: new Set<string>() };
  for (const t of tokens) {
    for (const tier of ["low", "medium", "high"] as const) if (NAME_CUES[tier].includes(t)) hits[tier].add(t);
  }
  // The o-series name (o3, o4) is the reasoning tier only when no other word names a tier: "o4-mini" is small.
  if (hits.low.size + hits.medium.size + hits.high.size === 0) for (const t of tokens) if (O_SERIES.test(t)) hits.high.add(t);
  const size = (n: number) => hits.low.size > 0 ? n : n;
  void size;
  let level: NameAnalysis["level"] = null;
  const reasons: string[] = [];
  const words = (s: Set<string>) => [...s].join("/");
  if (hits.low.size > 0 && hits.high.size > 0) {
    level = "medium";
    reasons.push("name has both a small-tier word (" + words(hits.low) + ") and a large-tier word (" + words(hits.high) + "): MEDIUM");
  } else if (hits.low.size > 0) {
    level = "low";
    reasons.push("name word " + words(hits.low) + " marks the small tier");
  } else if (hits.high.size > 0) {
    level = "high";
    reasons.push("name word " + words(hits.high) + " marks the large tier" + (hits.medium.size > 0 ? " (over " + words(hits.medium) + ")" : ""));
  } else if (hits.medium.size > 0) {
    level = "medium";
    reasons.push("name word " + words(hits.medium) + " marks the standard tier");
  }
  const all = new Set([...NAME_CUES.low, ...NAME_CUES.medium, ...NAME_CUES.high]);
  const family = tokens.filter((t) => /^[a-z]/.test(t) && !all.has(t) && !FAMILY_NOISE.has(t) && !O_SERIES.test(t)).map((t) => t.replace(/\d+(?:\.\d+)?$/, "")).filter((t) => t !== "").slice(0, 1).join("") || (tokens[0] ?? "");
  const version = versionOf(tokens);
  if (version !== null) reasons.push("version " + version);
  return { level, family, version, reasons };
}

/**
 * Inside one family and one tier the newer version is placed higher: returns each id's 0-based rank among the ids of its
 * (family, name-level) group, newest highest. Ids with no version, or alone in their group, rank 0. Used only as a small score tie-break.
 */
export function versionRanks(modelIds: readonly string[]): Map<string, number> {
  const groups = new Map<string, Array<{ id: string; v: number }>>();
  for (const id of modelIds) {
    const a = analyzeModelName(id);
    if (a.version === null) continue;
    const key = a.family + "|" + (a.level ?? "?");
    groups.set(key, [...(groups.get(key) ?? []), { id, v: a.version }]);
  }
  const out = new Map<string, number>(modelIds.map((id) => [id, 0]));
  for (const g of groups.values()) {
    const versions = [...new Set(g.map((x) => x.v))].sort((a, b) => a - b);
    for (const x of g) out.set(x.id, versions.indexOf(x.v));
  }
  return out;
}

/** Where a benchmark score came from: the leaderboard ids (or a label for the user's own file) behind it. */
export type BenchmarkSourcer = (modelId: string) => string[];

export interface LevelResult {
  level: Level;
  /** What the brain sees. */
  wire: Tier;
  basis: "override" | "benchmark" | "estimate";
  /** manual: the user set it; measured: from a benchmark score; estimated: catalog signals only (never above HIGH). */
  confidence: "manual" | "measured" | "estimated";
  score: number | null;
  /** An estimate whose name says nothing about its tier: it stays at the catalog default and is flagged, never guessed. */
  unmeasured?: boolean;
  /** For a benchmark level: the sources that contributed (leaderboard ids), when known. */
  sources?: string[];
  reasons: string[];
}

const clamp = (i: number): Level => LEVELS[Math.max(0, Math.min(LEVELS.length - 1, i))]!;
const atMost = (l: Level, cap: Level): Level => (compareLevels(l, cap) > 0 ? cap : l);
const atLeast = (l: Level, floor: Level): Level => (compareLevels(l, floor) < 0 ? floor : l);

/** The level a benchmark score reaches (0..100, clamped). */
export function levelFromScore(score: number): Level {
  const s = Math.max(0, Math.min(100, score));
  let out: Level = LEVEL_TABLE[0]!.id;
  for (const l of LEVEL_TABLE) if (s >= l.minScore) out = l.id;
  return out;
}

export interface LevelDeps {
  score?: BenchmarkScorer;
  /** The sources behind a model's score, for the explanation. */
  sources?: BenchmarkSourcer;
  override?: LevelOverride;
}

export function deriveLevel(s: LevelSignals, deps: LevelDeps = {}): LevelResult {
  const done = (level: Level, basis: LevelResult["basis"], score: number | null, reasons: string[]): LevelResult => ({
    level, wire: levelToWire(level), basis, confidence: basis === "override" ? "manual" : basis === "benchmark" ? "measured" : "estimated", score, reasons,
  });

  const forced = deps.override?.(s.key ?? s.modelId, s.modelId) ?? null;
  if (forced !== null && isLevel(forced)) return done(forced, "override", null, ["set by the user"]);

  let measured: number | null = null;
  try { measured = deps.score?.(s.modelId) ?? null; } catch { measured = null; }
  if (measured !== null && Number.isFinite(measured)) {
    const level = levelFromScore(measured);
    let sources: string[] = [];
    try { sources = deps.sources?.(s.modelId) ?? []; } catch { sources = []; }
    const r = done(level, "benchmark", Math.round(measured), ["benchmark score " + Math.round(measured) + (sources.length > 0 ? " (" + sources.join(", ") + ")" : "")]);
    return sources.length > 0 ? { ...r, sources } : r;
  }

  // Estimate from catalog data.
  const reasons: string[] = [];
  const named = analyzeModelName(s.modelId);
  let unmeasured = false;
  let level: Level;
  if (named.level !== null) {
    level = named.level;
    reasons.push(...named.reasons.filter((r) => /name/.test(r)), "no benchmark score");
  } else {
    level = LEGACY_START[s.legacyTier ?? "balanced"];
    unmeasured = true;
    reasons.push("catalog tier " + (s.legacyTier ?? "balanced") + " (no benchmark score; the name says nothing about its tier: unmeasured)");
  }
  if (typeof s.priceInPerM === "number" && s.priceInPerM >= PRICE_RAISE_AT) {
    const before = level;
    level = atLeast(level, "high");
    if (level !== before) reasons.push("price $" + s.priceInPerM + "/M input: at least " + levelLabel("high"));
  } else if (typeof s.priceInPerM === "number" && s.priceInPerM > 0 && s.priceInPerM <= PRICE_CAP_AT) {
    const before = level;
    level = atMost(level, "medium");
    if (level !== before) reasons.push("price $" + s.priceInPerM + "/M input: at most " + levelLabel("medium"));
  }
  if (typeof s.contextWindow === "number" && s.contextWindow > 0) {
    for (const [limit, cap] of CONTEXT_CAPS) {
      if (s.contextWindow < limit) {
        const before = level;
        level = atMost(level, cap);
        if (level !== before) reasons.push("context window " + s.contextWindow + " tokens: at most " + levelLabel(cap));
        break;
      }
    }
  }
  const capped = atMost(clamp(levelIndex(level)), ESTIMATE_CEILING);
  if (s.local === true) reasons.push("runs locally");
  else if (s.free === true) reasons.push("free");
  const out = done(capped, "estimate", null, reasons);
  return unmeasured ? { ...out, unmeasured: true } : out;
}

/* ------------------------------------------------------------ per-capability levels */

/** What a capability scorer reports for one capability: a 0..100 score and where it came from (benchmarks/store.ts capabilityScores). */
export interface CapabilityScore {
  score: number;
  /** Benchmark ids behind the score. */
  sources: string[];
  /** Evidence status of the best source: VERIFIED, REPORTED, ... (benchmarks/records.ts). */
  status: string;
  /** Every source behind it is OUTDATED. */
  stale: boolean;
}
export type CapabilityScorer = (modelId: string) => Partial<Record<Capability, CapabilityScore>>;
/** Pass-rate evidence from the harness's own verified outcomes (outcomes/reliability.ts modelReliability). */
export type ReliabilityScorer = (modelId: string) => { score: number; effectiveN: number } | null;

/**
 * Reliability is a pass RATE (0..1), not a percentile, so it has its own bands. Not calibrated on a population (there is none yet):
 * a proposal, used only with at least RELIABILITY_MIN_N of decayed evidence, and reported as basis "outcomes".
 */
export const RELIABILITY_BANDS: ReadonlyArray<{ id: Level; min: number }> = [
  { id: "low", min: 0 }, { id: "medium", min: 0.5 }, { id: "high", min: 0.7 }, { id: "max", min: 0.85 }, { id: "extra", min: 0.95 },
];
export const RELIABILITY_MIN_N = 10;

export interface CapabilityLevel {
  capability: Capability;
  /** null when unmeasured: a capability with no measured evidence has no level (it is never guessed from a name or the overall level). */
  level: Level | null;
  basis: "benchmark" | "outcomes" | "none";
  unmeasured: boolean;
  score: number | null;
  /** Evidence status of the best source (VERIFIED, REPORTED, OUTDATED, ...), when measured. */
  evidence: string | null;
  /** The evidence is all OUTDATED: the level is the last known, not a current one. */
  stale: boolean;
  sources: string[];
  reasons: string[];
}

export interface CapabilityDeps {
  capabilities?: CapabilityScorer;
  reliability?: ReliabilityScorer;
}

/** The level a pass rate reaches (RELIABILITY_BANDS). */
export function levelFromPassRate(rate: number): Level {
  let out: Level = "low";
  for (const b of RELIABILITY_BANDS) if (rate >= b.min) out = b.id;
  return out;
}

/**
 * Levels per capability from measured evidence only. Each entry says its basis and whether it is unmeasured; the overall level
 * (deriveLevel) is a separate answer and is not used to fill a gap.
 */
export function deriveCapabilityLevels(modelId: string, deps: CapabilityDeps = {}): Record<Capability, CapabilityLevel> {
  let measured: Partial<Record<Capability, CapabilityScore>> = {};
  try { measured = deps.capabilities?.(modelId) ?? {}; } catch { measured = {}; }
  let rel: { score: number; effectiveN: number } | null = null;
  try { rel = deps.reliability?.(modelId) ?? null; } catch { rel = null; }
  const out = {} as Record<Capability, CapabilityLevel>;
  for (const cap of CAPABILITY_IDS) {
    if (cap === "reliability") {
      if (rel !== null && Number.isFinite(rel.score) && rel.effectiveN >= RELIABILITY_MIN_N) {
        out[cap] = { capability: cap, level: levelFromPassRate(rel.score), basis: "outcomes", unmeasured: false, score: Math.round(rel.score * 100), evidence: "VERIFIED", stale: false, sources: ["outcome ledger"],
          reasons: ["verified pass rate " + Math.round(rel.score * 100) + "% over " + Math.round(rel.effectiveN) + " decayed outcomes"] };
      } else {
        out[cap] = { capability: cap, level: null, basis: "none", unmeasured: true, score: null, evidence: null, stale: false, sources: [],
          reasons: [rel === null ? "no verified outcomes for this model" : "only " + Math.round(rel.effectiveN * 10) / 10 + " decayed outcomes (needs " + RELIABILITY_MIN_N + ")"] };
      }
      continue;
    }
    const m = measured[cap];
    if (m === undefined || !Number.isFinite(m.score)) {
      out[cap] = { capability: cap, level: null, basis: "none", unmeasured: true, score: null, evidence: null, stale: false, sources: [], reasons: ["no benchmark measures " + cap + " for this model (unmeasured)"] };
      continue;
    }
    const level = levelFromScore(m.score);
    out[cap] = { capability: cap, level, basis: "benchmark", unmeasured: false, score: Math.round(m.score), evidence: m.status, stale: m.stale, sources: m.sources,
      reasons: ["benchmark score " + Math.round(m.score) + " (" + m.sources.join(", ") + "), evidence " + m.status + (m.stale ? ", OUTDATED" : "")] };
  }
  return out;
}

/**
 * The shared resolver the server configures once at start (context.ts): benchmark scores and manual
 * overrides plug in here, and every call site (router list, inventory candidates, pool view) asks it.
 */
export class LevelResolver {
  private scorer: BenchmarkScorer | undefined;
  private overrider: LevelOverride | undefined;
  private sourcer: BenchmarkSourcer | undefined;
  private capDeps: CapabilityDeps = {};

  /** Plugs in per-capability evidence (benchmarks/routes.ts does this at start). Separate from `configure` so neither replaces the other. */
  configureCapabilities(deps: CapabilityDeps): void {
    this.capDeps = deps;
  }

  /** Levels per capability for a model id, each with its basis and `unmeasured`. */
  resolveCapabilities(modelId: string): Record<Capability, CapabilityLevel> {
    return deriveCapabilityLevels(modelId, this.capDeps);
  }

  configure(deps: LevelDeps): void {
    this.scorer = deps.score;
    this.overrider = deps.override;
    this.sourcer = deps.sources;
  }

  resolve(s: LevelSignals): LevelResult {
    return deriveLevel(s, { ...(this.scorer !== undefined ? { score: this.scorer } : {}), ...(this.overrider !== undefined ? { override: this.overrider } : {}), ...(this.sourcer !== undefined ? { sources: this.sourcer } : {}) });
  }
}

export const levelResolver = new LevelResolver();
