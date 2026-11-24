/**
 * RLVR reward functions: pure, deterministic, no I/O, no model calls.
 *
 * The one rule: a reward may only come from something a program checked. A pass the harness did not verify earns nothing,
 * and a result is never credited when the checker could have been influenced by the thing being graded (tests edited,
 * verification skipped, the model grading itself). See docs/engineering/RLVR_MODEL_PROGRESS.md section 6 for the formulas.
 */
import type { ZodTypeAny } from "zod";

/** The harness's verdict for a task or attempt (mirrors session/task-state.ts VerificationStatus). */
export type Verdict = "pass" | "fail" | "unverified" | "not-applicable";

/** Who produced the verdict. Only "harness" (a program run by the harness) can earn credit. */
export type VerifierSource = "harness" | "model" | "none";

/* ------------------------------------------------------------------ outcome */

/** 1 for a verified pass. Everything else is 0: a fail earns nothing and an unverified pass earns nothing either. */
export function outcomeReward(verdict: Verdict): 0 | 1 {
  return verdict === "pass" ? 1 : 0;
}

/** True when the verdict is decisive (a program said pass or fail). Unverified and not-applicable carry no signal. */
export const isDecisive = (verdict: Verdict): boolean => verdict === "pass" || verdict === "fail";

/* ------------------------------------------------------------ tool-call shape */

export interface ToolCallCheck {
  name: string;
  /** The name is a tool the agent was actually offered. */
  known: boolean;
  /** The arguments parsed against the tool's schema. */
  argsValid: boolean;
}

/** Fraction of tool calls that were well-formed (known tool and valid arguments). null when there were no calls. */
export function toolCallValidity(calls: readonly ToolCallCheck[]): number | null {
  if (calls.length === 0) return null;
  return calls.filter((c) => c.known && c.argsValid).length / calls.length;
}

/** 1 when `value` satisfies the schema, else 0. */
export function schemaValidity(value: unknown, schema: ZodTypeAny): 0 | 1 {
  return schema.safeParse(value).success ? 1 : 0;
}

/* ------------------------------------------------------------------ routing */

export const LEVEL_ORDER: readonly string[] = ["easy", "low", "medium", "hard", "high", "max", "extra"];

/** Rank of a level name across the 3-level ledger scale and the 5-level router scale; -1 when unknown. */
export function levelRank(level: string): number {
  const l = level.toLowerCase();
  // ledger scale easy < medium < hard; router scale low < medium < high < max < extra. Map both onto 0..4.
  const table: Record<string, number> = { easy: 0, low: 0, medium: 1, hard: 2, high: 2, max: 3, extra: 4 };
  return table[l] ?? -1;
}

export interface RoutingInput {
  /** What the router/brain decided before the task ran. */
  decidedApp: string;
  decidedLevel: string;
  /** What actually produced the final verified result (the app after any fallback). */
  finalApp: string;
  verdict: Verdict;
  /** The cheapest level known to pass for this prompt (from sibling attempts), when available. */
  minPassingLevel?: string;
}

/** Each level above the cheapest passing one costs this much of the routing reward. */
export const OVERPROVISION_COST = 0.25;

/**
 * Did the routing decision turn out right? null when the later outcome was not verified (no credit, no blame).
 * 0 on a verified fail or when a fallback app, not the decided one, produced the result.
 * Otherwise 1, minus OVERPROVISION_COST per level spent above the cheapest level that passed.
 */
export function routingReward(i: RoutingInput): number | null {
  if (!isDecisive(i.verdict)) return null;
  if (i.verdict === "fail") return 0;
  if (i.decidedApp !== i.finalApp) return 0;
  let r = 1;
  if (i.minPassingLevel !== undefined) {
    const over = levelRank(i.decidedLevel) - levelRank(i.minPassingLevel);
    if (over > 0 && levelRank(i.minPassingLevel) >= 0) r -= OVERPROVISION_COST * over;
  }
  return Math.max(0, r);
}

/* ---------------------------------------------------------------- penalties */

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** Latency cost 0..1: elapsed time over the budget for this kind of task. */
export const latencyPenalty = (durationMs: number, budgetMs: number): number => (budgetMs > 0 ? clamp01(durationMs / budgetMs) : 0);
/** Quota cost 0..1: the share of the connection's window this attempt used. */
export const quotaPenalty = (fractionOfWindowUsed: number): number => clamp01(fractionOfWindowUsed);
/** Fallback cost 0..1: each fallback hop, saturating at `maxHops`. */
export const fallbackPenalty = (hops: number, maxHops = 3): number => clamp01(hops / maxHops);
/** Repair cost 0..1: repair rounds used out of those allowed. */
export const repairPenalty = (rounds: number, maxRounds = 2): number => clamp01(rounds / maxRounds);

/* ----------------------------------------------------------- hacking guard */

/**
 * Files that define "correct": tests, test configs and the build/verify entry points. An agent that edits them can
 * make any result pass, so a change to a pre-existing one voids the reward. New test files an agent adds are allowed.
 */
export const DEFAULT_PROTECTED_PATTERNS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|spec|specs|e2e)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go)$/i,
  /(^|\/)conftest\.py$/i,
  /(^|\/)(vitest|jest|playwright|karma)\.config\.[cm]?[jt]s$/i,
  /(^|\/)(pytest\.ini|tox\.ini|setup\.cfg|noxfile\.py)$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)\.github\/workflows\//i,
];

export interface FileChange {
  path: string;
  status: "created" | "modified" | "deleted";
}

/** Protected files the agent modified or deleted (created files are not violations). */
export function protectedViolations(changes: readonly FileChange[], patterns: readonly RegExp[] = DEFAULT_PROTECTED_PATTERNS): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (c.status === "created") continue;
    const p = c.path.replace(/\\/g, "/");
    if (patterns.some((re) => re.test(p))) out.push(p);
  }
  return out;
}

export type GuardReason = "verification-not-run" | "self-graded" | "tests-modified" | "verifier-errored";

export interface GuardInput {
  verdict: Verdict;
  verifierSource: VerifierSource;
  /** The harness ran the verifier (a command executed and returned) for this attempt. */
  verificationRan: boolean;
  /** Pre-existing protected files the attempt changed (protectedViolations()), or an explicit flag from the harness. */
  testsModified: boolean;
  protectedViolations?: readonly string[];
  /** The verification run was aborted or crashed instead of deciding. */
  verifierErrored?: boolean;
}

export interface GuardResult {
  tripped: boolean;
  reasons: GuardReason[];
}

export function hackingGuard(i: GuardInput): GuardResult {
  const reasons: GuardReason[] = [];
  if (!i.verificationRan || !isDecisive(i.verdict)) reasons.push("verification-not-run");
  if (i.verifierSource !== "harness") reasons.push("self-graded");
  if (i.testsModified || (i.protectedViolations?.length ?? 0) > 0) reasons.push("tests-modified");
  if (i.verifierErrored === true) reasons.push("verifier-errored");
  return { tripped: reasons.length > 0, reasons };
}

/* ---------------------------------------------------------------- composite */

/**
 * Composite reward. Exact form (documented in the engineering record):
 *   gain    = W.outcome*outcome + W.tool*tool + W.schema*schema + W.routing*routing   (null components skipped)
 *   gain    = outcome==1 ? gain : min(gain, SHAPING_CAP)            (format shaping can never rival a pass)
 *   penalty = W.latency*lat + W.quota*quota + W.fallback*fb + W.repair*rep
 *   total   = guard.tripped ? 0 : gain - penalty
 * Range with default weights: [-0.20, 1.30].
 */
export interface RewardWeights {
  outcome: number;
  tool: number;
  schema: number;
  routing: number;
  latency: number;
  quota: number;
  fallback: number;
  repair: number;
}

export const DEFAULT_WEIGHTS: Readonly<RewardWeights> = {
  outcome: 1.0,
  tool: 0.05,
  schema: 0.05,
  routing: 0.2,
  latency: 0.05,
  quota: 0.05,
  fallback: 0.05,
  repair: 0.05,
};

/** The most a failed or unverified attempt can earn from format shaping. */
export const SHAPING_CAP = 0.1;

export interface RewardInput {
  verdict: Verdict;
  verifierSource: VerifierSource;
  verificationRan: boolean;
  testsModified?: boolean;
  protectedViolations?: readonly string[];
  verifierErrored?: boolean;
  toolCalls?: readonly ToolCallCheck[];
  /** Result of schemaValidity() for the structured output the task required, when it required one. */
  schemaOk?: 0 | 1;
  routing?: RoutingInput;
  durationMs?: number;
  /** Time allowed for a task of this kind; latency cost is zero without it. */
  budgetMs?: number;
  quotaFraction?: number;
  fallbackHops?: number;
  repairRounds?: number;
}

export interface RewardComponents {
  outcome: number;
  tool: number | null;
  schema: number | null;
  routing: number | null;
  latency: number;
  quota: number;
  fallback: number;
  repair: number;
}

export interface RewardBreakdown {
  components: RewardComponents;
  /** Final scalar used for training and ranking. 0 whenever the guard tripped. */
  total: number;
  guard: GuardResult;
  /** What the total would have been without the guard: kept for audit, never trained on. */
  unguardedTotal: number;
  weights: RewardWeights;
}

export function compositeReward(i: RewardInput, weights: RewardWeights = DEFAULT_WEIGHTS): RewardBreakdown {
  const guard = hackingGuard({
    verdict: i.verdict, verifierSource: i.verifierSource, verificationRan: i.verificationRan, testsModified: i.testsModified ?? false,
    ...(i.protectedViolations !== undefined ? { protectedViolations: i.protectedViolations } : {}),
    ...(i.verifierErrored !== undefined ? { verifierErrored: i.verifierErrored } : {}),
  });
  const outcome = outcomeReward(i.verdict);
  const tool = i.toolCalls !== undefined ? toolCallValidity(i.toolCalls) : null;
  const schema = i.schemaOk ?? null;
  const routing = i.routing !== undefined ? routingReward({ ...i.routing, verdict: i.verdict }) : null;
  const components: RewardComponents = {
    outcome, tool, schema, routing,
    latency: latencyPenalty(i.durationMs ?? 0, i.budgetMs ?? 0),
    quota: quotaPenalty(i.quotaFraction ?? 0),
    fallback: fallbackPenalty(i.fallbackHops ?? 0),
    repair: repairPenalty(i.repairRounds ?? 0),
  };
  let gain = weights.outcome * outcome + weights.tool * (tool ?? 0) + weights.schema * (schema ?? 0) + weights.routing * (routing ?? 0);
  if (outcome !== 1) gain = Math.min(gain, SHAPING_CAP);
  const penalty = weights.latency * components.latency + weights.quota * components.quota + weights.fallback * components.fallback + weights.repair * components.repair;
  const unguardedTotal = round6(gain - penalty);
  return { components, total: guard.tripped ? 0 : unguardedTotal, guard, unguardedTotal, weights: { ...weights } };
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
