/**
 * Fallback (Phase 9 E): when an app/model cannot continue, who takes the unfinished work.
 *
 * Three tiers, tried in this order (a tier whose cause rules it out is skipped, e.g. an application-wide failure
 * skips "same app, other model"):
 *   1. same application, another model;
 *   2. another provider;
 *   3. another application.
 * Inside a tier: SAME LEVEL FIRST (then higher, which is allowed), and a LOWER level only when it still meets
 * the task's minimum. A downgrade is never silent: a critical task is never lowered without the user's approval,
 * and a drop of two or more levels (a significant quality trade-off) or below the minimum always asks.
 *
 * Also the continuity handoff: everything the next app needs to continue ONLY the unfinished work, hashed, with
 * the original request and the approved prompt unchanged.
 */
import { compareLevels, levelIndex, type Level } from "./levels.js";
import type { QuotaScope } from "./quota-policy.js";
import { hashText } from "./prompt-builder.js";

export type FallbackTier = "same-app-other-model" | "other-provider" | "other-app" | "downgrade";

export interface FallbackCandidate {
  key: string;
  appId: string;
  providerId: string;
  modelId: string | null;
  level: Level;
  /** Resting, not connected, or its quota does not fit: not eligible now. */
  available: boolean;
  /** Why it is not available (shown in the plan). */
  unavailableReason?: string;
  /** Quota fit from quota-policy (a "no" makes it unavailable; "unknown" keeps it, last in its group). */
  quotaFit?: "yes" | "no" | "unknown";
}

export interface FailedParty {
  appId: string;
  providerId: string;
  modelId: string | null;
  level: Level;
  scope: QuotaScope;
  reason: string;
}

export interface FallbackTask {
  minLevel: Level;
  /** The level the task was planned at (the class). */
  plannedLevel: Level;
  critical: boolean;
}

export interface FallbackPolicy {
  /** The user approved lower-quality continuation for this task (recorded, never assumed). */
  approvedDowngrade?: boolean;
  /** Keys already tried and failed for this task: never picked again. */
  excluded?: string[];
}

export type FallbackPlan =
  | { kind: "switch"; tier: FallbackTier; to: FallbackCandidate; why: string[] }
  | { kind: "needs-approval"; tier: FallbackTier; to: FallbackCandidate; qualityDrop: number; why: string[] }
  | { kind: "none"; why: string[] };

/** Tiers a failure's scope makes useless: an app-wide failure cannot be cured by another model of the same app, etc. */
function tiersFor(scope: QuotaScope): FallbackTier[] {
  switch (scope) {
    case "model":
    case "session":
      return ["same-app-other-model", "other-provider", "other-app"];
    case "provider":
    case "account":
    case "api-key":
      return ["other-provider", "other-app"];
    default:
      return ["other-app", "other-provider"];
  }
}

const inTier = (c: FallbackCandidate, failed: FailedParty, tier: FallbackTier): boolean => {
  if (tier === "same-app-other-model") return c.appId === failed.appId && c.modelId !== failed.modelId;
  if (tier === "other-provider") return c.providerId !== failed.providerId;
  return c.appId !== failed.appId;
};

/** Order inside a tier: same level as the failed one, then higher (closest first), then lower; unknown quota after known; stable. */
function orderWithin(list: FallbackCandidate[], failed: FailedParty): FallbackCandidate[] {
  const dist = (c: FallbackCandidate): number => {
    const d = levelIndex(c.level) - levelIndex(failed.level);
    return d === 0 ? 0 : d > 0 ? d : Math.abs(d) + 0.5;
  };
  const known = (c: FallbackCandidate): number => (c.quotaFit === "unknown" ? 1 : 0);
  return list.map((c, i) => ({ c, i })).sort((a, b) => known(a.c) - known(b.c) || dist(a.c) - dist(b.c) || a.i - b.i).map((x) => x.c);
}

export function planFallback(failed: FailedParty, candidates: FallbackCandidate[], task: FallbackTask, policy: FallbackPolicy = {}): FallbackPlan {
  const why: string[] = ["failed: " + failed.appId + (failed.modelId !== null ? "/" + failed.modelId : "") + " (" + failed.scope + " scope: " + failed.reason + ")"];
  const excluded = new Set(policy.excluded ?? []);
  const usable = candidates.filter((c) => {
    if (c.key === (failed.appId + "/" + (failed.modelId ?? "default"))) return false;
    if (excluded.has(c.key)) return false;
    if (!c.available || c.quotaFit === "no") {
      why.push("skipped " + c.key + ": " + (c.unavailableReason ?? (c.quotaFit === "no" ? "its quota does not fit" : "not available")));
      return false;
    }
    return true;
  });
  const needMin = (c: FallbackCandidate): boolean => compareLevels(c.level, task.minLevel) >= 0;
  let blockedByApproval: { tier: FallbackTier; to: FallbackCandidate; drop: number } | null = null;

  for (const tier of tiersFor(failed.scope)) {
    const inThis = orderWithin(usable.filter((c) => inTier(c, failed, tier)), failed);
    if (inThis.length === 0) {
      why.push("tier " + tier + ": no available candidate");
      continue;
    }
    // Same level or higher: no quality lost, taken at once.
    const sameOrHigher = inThis.find((c) => compareLevels(c.level, failed.level) >= 0 && needMin(c));
    if (sameOrHigher !== undefined) {
      why.push("tier " + tier + ": " + sameOrHigher.key + " (level " + sameOrHigher.level + ", " + (sameOrHigher.level === failed.level ? "same level" : "higher level") + ")");
      return { kind: "switch", tier, to: sameOrHigher, why };
    }
    // Lower than the failed one. Remember the best lower option; a later tier may still offer the same level, which wins.
    const lower = inThis.find(needMin) ?? null;
    if (lower !== null && blockedByApproval === null) {
      const drop = levelIndex(failed.level) - levelIndex(lower.level);
      blockedByApproval = { tier, to: lower, drop };
    }
    if (lower === null) why.push("tier " + tier + ": candidates exist but all are below the task's minimum level " + task.minLevel);
  }

  if (blockedByApproval !== null) {
    const { to, drop } = blockedByApproval;
    const significant = drop >= 2 || task.critical || levelIndex(to.level) < levelIndex(task.plannedLevel) - 1;
    if (!significant || policy.approvedDowngrade === true) {
      if (policy.approvedDowngrade === true && significant) why.push("lower level accepted: the user approved the trade-off");
      return { kind: "switch", tier: "downgrade", to, why: [...why, "downgrade: " + to.key + " (level " + to.level + ", " + drop + " level(s) below the failed one, still meets the minimum " + task.minLevel + ")"] };
    }
    return { kind: "needs-approval", tier: "downgrade", to, qualityDrop: drop, why: [...why, "downgrade needs the user's approval: " + to.key + " is " + drop + " level(s) lower" + (task.critical ? " and the task is critical" : "")] };
  }

  // Nothing meets the minimum at all: offered only with approval, never taken silently.
  const below = usable.filter((c) => !needMin(c)).sort((a, b) => levelIndex(b.level) - levelIndex(a.level))[0];
  if (below !== undefined) {
    const drop = levelIndex(failed.level) - levelIndex(below.level);
    if (policy.approvedDowngrade === true && !task.critical) return { kind: "switch", tier: "downgrade", to: below, why: [...why, "below the minimum " + task.minLevel + " but the user approved it"] };
    return { kind: "needs-approval", tier: "downgrade", to: below, qualityDrop: drop, why: [...why, "no candidate meets the minimum level " + task.minLevel + "; " + below.key + " (level " + below.level + ") is the best available and needs the user's approval" + (task.critical ? " (critical task: approval must be explicit)" : "")] };
  }
  return { kind: "none", why: [...why, "no eligible candidate: the task stays suspended with its saved state"] };
}

// ---------------------------------------------------------------------------------------------
// Continuity payload
// ---------------------------------------------------------------------------------------------

export interface ContinuityInput {
  taskId: string;
  /** The user's request, verbatim. */
  originalRequest: string;
  /** The prompt the user/harness approved (its text and hash). */
  approvedPrompt: { text: string; hash: string; version: string };
  objective: string;
  completed: string[];
  remaining: string[];
  fileChanges: Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>;
  /** Unified diffs, one per changed file (possibly truncated by the caller). */
  diffs: Array<{ path: string; diff: string }>;
  tests: Array<{ command: string; result: "passed" | "failed"; detail?: string }>;
  sessionState: { sessionId: string | null; sessionStatus: "live" | "expired" | "closed" | "unknown"; checkpointId?: string | null };
  failed: { appId: string; providerId: string; modelId: string | null; scope: QuotaScope; reason: string };
  /** The workspace execution lease token the next executor must take over. */
  workspace: { path: string; leaseFence: number | null };
}

export interface ContinuityPayload extends ContinuityInput {
  schema: "continuity/1";
  /** sha256 over everything but this field: the same payload always hashes the same. */
  hash: string;
}

const MAX_DIFF_CHARS = 12_000;

const FILE_TOKEN = /[\w\./-]+\.[A-Za-z]\w{0,7}\b/g;

/**
 * The sentences of the request that are not yet satisfied, when that can be derived (never invented):
 *  - a sentence that names files is satisfied when every named file is among the changed files;
 *  - any sentence is satisfied when a completed item contains it (or it contains the completed item);
 *  - everything else is still to do. With nothing done, that is every sentence.
 * The caller merges this with the handoff's pending/next actions (the existing rule) and the verification failure text.
 */
export function deriveRemaining(request: string, completed: string[], fileChanges: Array<{ path: string }>): string[] {
  const sentences = request.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter((x) => x.length > 0);
  const norm = (x: string): string => x.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
  const done = completed.map(norm);
  const changed = fileChanges.map((f) => f.path.toLowerCase().replace(/\\/g, "/"));
  const out: string[] = [];
  for (const s of sentences) {
    const n = norm(s);
    if (done.some((d) => d !== "" && (d.includes(n) || n.includes(d)))) continue;
    const files = (s.match(FILE_TOKEN) ?? []).map((f) => f.toLowerCase());
    if (files.length > 0 && files.every((f) => changed.some((c) => c === f || c.endsWith("/" + f)))) continue;
    out.push(s);
  }
  return out;
}

export function buildContinuity(input: ContinuityInput): ContinuityPayload {
  const diffs = input.diffs.map((d) => ({ path: d.path, diff: d.diff.length > MAX_DIFF_CHARS ? d.diff.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]" : d.diff }));
  const body = { ...input, diffs, schema: "continuity/1" as const };
  return { ...body, hash: hashText(JSON.stringify(body)) };
}

/** The text the next app is given: what is done (never redone), what remains, and the original words. */
export function renderContinuity(p: ContinuityPayload): string {
  const lines: string[] = [];
  lines.push("## Continuation of task " + p.taskId + " (harness-generated)");
  lines.push("The previous executor (" + p.failed.appId + (p.failed.modelId !== null ? "/" + p.failed.modelId : "") + ") stopped: " + p.failed.reason + " (" + p.failed.scope + " scope).");
  lines.push("Continue ONLY the unfinished work. Do not redo anything listed as completed. The workspace already contains the changes below; you are the only writer from now on.");
  lines.push("");
  lines.push("### Original request (verbatim)\n<<<\n" + p.originalRequest + "\n>>>");
  lines.push("### Objective\n" + p.objective);
  lines.push("### Completed\n" + (p.completed.length > 0 ? p.completed.map((c) => "- " + c).join("\n") : "- nothing recorded"));
  lines.push("### Remaining\n" + (p.remaining.length > 0 ? p.remaining.map((c) => "- " + c).join("\n") : "- nothing recorded: check the objective against the workspace before doing anything"));
  lines.push("### File changes so far\n" + (p.fileChanges.length > 0 ? p.fileChanges.map((f) => "- " + f.status + " " + f.path).join("\n") : "- none"));
  if (p.diffs.length > 0) lines.push("### Diffs\n" + p.diffs.map((d) => "#### " + d.path + "\n```diff\n" + d.diff + "\n```").join("\n"));
  lines.push("### Tests so far\n" + (p.tests.length > 0 ? p.tests.map((t) => "- " + t.result + ": " + t.command + (t.detail !== undefined ? " (" + t.detail.slice(0, 200) + ")" : "")).join("\n") : "- none run"));
  lines.push("### Previous session\n" + (p.sessionState.sessionId ?? "none") + " (" + p.sessionState.sessionStatus + ")" + (p.sessionState.checkpointId != null ? ", checkpoint " + p.sessionState.checkpointId : ""));
  lines.push("### Approved prompt\nversion " + p.approvedPrompt.version + ", sha256 " + p.approvedPrompt.hash);
  return lines.join("\n\n");
}
