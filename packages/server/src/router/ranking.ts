/**
 * The capability-ranking engine with its explanation. For a task rating (easy / medium / hard) it returns every
 * candidate the router would consider, best first, and for each one WHY it stands where it does, in structured
 * fields a UI can show and a test can assert:
 *
 *   level        the five-level class the model was scored with (levels.ts);
 *   levelBasis   override (the user set it), benchmark (measured; `levelSources` names the leaderboards) or
 *                estimate (catalog signals only, never above HIGH: unknown evidence is not a verified high level);
 *   fit          points the level earned for this rating (LEVEL_FIT);
 *   windowMin    minutes left in the app's daily window, or null when it has none;
 *   rest         when the model is resting: until when and why (only listed with `includeResting`), else null;
 *   reliability  the outcome ledger's score 0..1, used only to order models the policy scored equal, else null;
 *   cost         local | free | login | paid | unknown;
 *   mode         native (the app works with its own files and tools) or bridge (Harness-Studio supplies them), from what the app's control
 *                last read of it; `reasonsForBridge` says why, `model` and `effort` are what the router would select in the app;
 *   unmeasured   the model's name says nothing about its tier and no benchmark knows it: it stays at the catalog default;
 *   reasons      the same facts as sentences.
 *
 * It ranks with ModelRouter.rank, so the explanation always describes the order the router really uses.
 */
import { planBridge, taskNeedsOf } from "./bridge.js";
import { chooseEffort } from "./effort.js";
import { compareLevels, levelIndex, levelLabel, type Level } from "./levels.js";
import type { CostClass, ModelCandidate, ModelRouter } from "./models.js";
import type { Difficulty } from "./rate.js";
import type { Router } from "./router.js";
import type { TaskAnalysis } from "./task-analysis.js";

export interface RankExplain {
  level: Level;
  levelBasis: "override" | "benchmark" | "estimate";
  /** The benchmark score 0..100 behind a measured level. */
  levelScore?: number;
  /** The leaderboards that contributed to a measured level. */
  levelSources?: string[];
  fit: number;
  windowMin: number | null;
  rest: { until: number; reason: string; state?: string } | null;
  reliability: number | null;
  cost: CostClass;
  /** native unless the app's control (read earlier) shows it cannot reach what a coding task needs. */
  mode: "native" | "bridge";
  reasonsForBridge: string[];
  /** The model and effort the router would select inside the app, from what the app lists; null when the app was not read or has no choice. */
  model: string | null;
  effort: string | null;
  unmeasured: boolean;
  reasons: string[];
}

/** What the explanation reads from the model router (all optional: a bare router explains from the candidate alone). */
export interface ExplainSource {
  controlSnapshot?: ModelRouter["controlSnapshot"];
  mayActDirectly?: ModelRouter["mayActDirectly"];
}

export interface RankedCandidate {
  /** 1 for the best; resting candidates come after the others. */
  rank: number;
  key: string;
  label: string;
  kind: ModelCandidate["kind"];
  score: number;
  tier: ModelCandidate["tier"];
  level: Level;
  why: string;
  explain: RankExplain;
}

const COST_TEXT: Record<CostClass, string> = { local: "runs on this machine", free: "free", login: "uses the signed-in account's allowance", paid: "paid per use", unknown: "price unknown" };

/** The structured explanation of one ranked candidate. A bare candidate (no facts kept) is explained from what it has. */
export function explainCandidate(c: ModelCandidate, task: Difficulty, router: Pick<Router, "windowMinutesLeft">, source: ExplainSource = {}): RankExplain {
  const meta = c.meta;
  const lv = meta?.levelResult;
  const level = lv?.level ?? c.level;
  const basis = lv?.basis ?? "estimate";
  const fit = meta?.fit ?? 0;
  const cost = meta?.cost ?? "unknown";
  const windowMin = meta?.appId !== undefined && meta.appId !== null ? router.windowMinutesLeft(meta.appId) : null;
  const rest = meta?.rest ?? null;
  const reliability = meta?.reliability ?? null;
  // The app's control, read earlier: the bridge plan for a coding task and the model and effort it would be set to.
  const appId = c.kind === "agent" ? null : c.kind === "direct" ? null : c.kind === "desktop-text" ? c.appId : c.agentId;
  const snap = appId === null ? null : (source.controlSnapshot?.(appId) ?? null);
  let mode: RankExplain["mode"] = "native";
  let reasonsForBridge: string[] = [];
  let model: string | null = null;
  let effort: string | null = null;
  if (snap !== null && appId !== null) {
    const plan = planBridge(snap.capabilities, taskNeedsOf(null), { mayActDirectly: source.mayActDirectly?.(appId) ?? false });
    mode = plan.mode;
    reasonsForBridge = plan.reasonsForBridge;
    if (c.kind === "cli-text" && c.modelId !== null) {
      const listed = snap.models?.find((x) => x.id === c.modelId && x.usable);
      if (listed !== undefined) {
        model = listed.id;
        effort = chooseEffort(task, listed.effortLevels);
      }
    }
  }

  const reasons: string[] = [];
  const basisText = basis === "override"
    ? "level " + levelLabel(level) + " set by the user"
    : basis === "benchmark"
      ? "level " + levelLabel(level) + " from benchmark score " + (lv?.score ?? "?") + ((lv?.sources?.length ?? 0) > 0 ? " (" + lv!.sources!.join(", ") + ")" : "")
      : "level " + levelLabel(level) + " is an estimate from catalog data" + (lv !== undefined && lv.reasons.length > 0 ? " (" + lv.reasons.join("; ") + ")" : "") + ", not verified";
  reasons.push(basisText);
  reasons.push("fit for a " + task + " task: " + (fit >= 0 ? "+" : "") + fit);
  if (windowMin !== null) reasons.push(windowMin > 0 ? "daily window: " + windowMin + " min left, spent before unwindowed models" : "daily window used up");
  reasons.push(COST_TEXT[cost]);
  if (reliability !== null) reasons.push("reliability " + reliability.toFixed(2) + " (only orders models with equal scores)");
  if (mode === "bridge") reasons.push("Harness-Studio bridges: " + reasonsForBridge.join("; "));
  if (model !== null) reasons.push("selected in the app: model " + model + (effort !== null ? ", effort " + effort : ""));
  if (lv?.unmeasured === true) reasons.push("unmeasured: the name says nothing about its tier");
  if (rest !== null) reasons.push("resting until " + new Date(rest.until).toISOString() + ": " + rest.reason);

  return {
    level,
    levelBasis: basis,
    ...(lv?.basis === "benchmark" && lv.score !== null ? { levelScore: lv.score } : {}),
    ...(lv?.sources !== undefined ? { levelSources: lv.sources } : {}),
    fit,
    windowMin,
    rest,
    reliability,
    cost,
    mode,
    reasonsForBridge,
    model,
    effort,
    unmeasured: lv?.unmeasured === true,
    reasons,
  };
}

/** Every candidate for this task rating, best first, each with its explanation. */
export async function rankWithExplanation(models: ModelRouter, router: Pick<Router, "windowMinutesLeft">, task: Difficulty, opts: { includeResting?: boolean } = {}): Promise<RankedCandidate[]> {
  const ranked = await models.rank(task, opts);
  // Apps whose control was not read yet are read in the background: the next view shows their mode, model and effort.
  for (const c of ranked) if (c.kind === "cli-text" && models.controlSnapshot(c.agentId) === null) models.warmControl(c.agentId);
  return ranked.map((c, i) => ({ rank: i + 1, key: c.key, label: c.label, kind: c.kind, score: Math.round(c.score * 10) / 10, tier: c.tier, level: c.level, why: c.why, explain: explainCandidate(c, task, router, models) }));
}

// ---------------------------------------------------------------------------------------------
// Task-aware selection (Phase 8 B): the ranked list judged against a task analysis. Pure: it reads
// RankedCandidate rows only. Never sends hard work to a weak model just because it is available, never
// spends a powerful one on trivial work when an adequate one exists, and says so plainly when nothing
// reaches the minimum level.
// ---------------------------------------------------------------------------------------------
export interface SelectionInput {
  analysis: Pick<TaskAnalysis, "complexity" | "minLevel" | "critical" | "requiredCapabilities">;
  /** Minutes the task is expected to take, so an open window too short for it is flagged. */
  estimatedMinutes?: number;
}

export interface SelectionRow {
  key: string;
  label: string;
  level: Level;
  /** adequate: meets the minimum; below-minimum: ranked but too weak; resting: unavailable now. */
  status: "adequate" | "below-minimum" | "resting";
  /** Levels above the task's class: a powerful model on a small task. */
  overkill: number;
  /** Position in the original ranking (the policy score order). */
  rank: number;
  notes: string[];
}

export interface Selection {
  /** The pick, or null when no available candidate meets the minimum. */
  chosen: RankedCandidate | null;
  /** Adequate candidates in the order they should be tried. */
  order: RankedCandidate[];
  rows: SelectionRow[];
  /** The strongest available candidate under the minimum, only to be offered to the user, never taken silently. */
  bestBelowMinimum: RankedCandidate | null;
  /** Said to the user, in words, whenever the minimum is not met or a trade-off is involved. */
  message: string;
  /** True when proceeding would need the user's approval (nothing meets the minimum). */
  needsApproval: boolean;
}

/** Orders the adequate candidates: the level closest to the task's class first (a level above costs more than needed), ties by the policy rank. */
export function selectForTask(ranked: RankedCandidate[], input: SelectionInput): Selection {
  const { analysis } = input;
  const target = analysis.complexity;
  const rows: SelectionRow[] = ranked.map((c, i) => {
    const notes: string[] = [];
    const resting = c.explain.rest !== null;
    const meets = compareLevels(c.level, analysis.minLevel) >= 0;
    if (resting) notes.push("resting: " + (c.explain.rest?.reason ?? ""));
    else if (!meets) notes.push("level " + c.level + " is under the minimum " + analysis.minLevel);
    if (c.explain.windowMin !== null && input.estimatedMinutes !== undefined && c.explain.windowMin > 0 && c.explain.windowMin < input.estimatedMinutes) notes.push("window has " + c.explain.windowMin + " min, task needs about " + input.estimatedMinutes + " (progress is saved before it ends)");
    if (c.explain.windowMin === 0) notes.push("its daily window is used up");
    if (c.explain.levelBasis === "estimate" && levelIndex(target) >= 2) notes.push("level is an estimate, not a measured benchmark");
    return { key: c.key, label: c.label, level: c.level, status: resting ? "resting" : meets ? "adequate" : "below-minimum", overkill: Math.max(0, levelIndex(c.level) - levelIndex(target)), rank: i, notes };
  });
  const adequate = rows.filter((r) => r.status === "adequate" && !(ranked[r.rank]!.explain.windowMin === 0));
  const byKey = new Map(ranked.map((c) => [c.key, c]));
  // Trivial work: the adequate candidate with the least overkill goes first, so a MAX model is not spent on a typo.
  // Hard work: the closest level at or above the class, then by policy rank; a candidate under the class but over the minimum comes after.
  const dist = (r: SelectionRow): number => {
    const d = levelIndex(r.level) - levelIndex(target);
    return d >= 0 ? d : Math.abs(d) + 0.5;
  };
  const sorted = [...adequate].sort((a, b) => dist(a) - dist(b) || a.rank - b.rank);
  for (const r of sorted) if (r.overkill >= 2) r.notes.push("more powerful than this task needs (" + r.overkill + " levels above), used only because nothing closer is available");
  const order = sorted.map((r) => byKey.get(r.key)!);
  const belowRows = rows.filter((r) => r.status === "below-minimum" && !(ranked[r.rank]!.explain.windowMin === 0)).sort((a, b) => levelIndex(b.level) - levelIndex(a.level) || a.rank - b.rank);
  const bestBelow = belowRows.length > 0 ? byKey.get(belowRows[0]!.key)! : null;
  const chosen = order[0] ?? null;
  let message: string;
  if (chosen !== null) {
    message = "Chosen " + chosen.label + " (level " + chosen.level + ") for a " + target + " task (minimum " + analysis.minLevel + ")" + (rows.find((r) => r.key === chosen.key)!.overkill >= 2 ? "; no closer level was available" : "") + ".";
  } else if (bestBelow !== null) {
    message = "No available candidate meets the minimum level " + analysis.minLevel + " for this " + target + " task" + (analysis.critical ? " (critical: it is not lowered)" : "") + ". The best available is " + bestBelow.label + " (level " + bestBelow.level + "); using it needs your approval.";
  } else {
    message = "No candidate is available for this task: " + (ranked.length === 0 ? "none is connected." : "every candidate is resting or its window is used up.");
  }
  return { chosen, order, rows, bestBelowMinimum: bestBelow, message, needsApproval: chosen === null && bestBelow !== null };
}
