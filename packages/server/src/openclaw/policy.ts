/**
 * The deterministic routing policy, ported from vci_brain/scenario/oracle.py (and the constants of
 * vci_brain/scenario/vocab.py) rule for rule. A model only supplies FACTS (intent, level, time, unclear, named
 * application); this function turns them into a decision. The harness stays the authority: the decision is advice
 * that still passes the router's own eligibility, quota, window and permission checks. Facts can never grant a
 * permission (nothing here reads or returns one).
 *
 * Parity is checked against the stored labels of vci_brain/artifacts/data/vci/test.jsonl (tests/openclaw-policy.test.ts).
 * The harness's own FIT table (router/models.ts) has the same numbers; this module keeps its own copy because the
 * parity contract is with the Python oracle, and a change on either side must show up in that test.
 */

export const INTENTS = [
  "conversation", "code_explanation", "code_generation", "bug_fix", "refactor", "repository_analysis", "feature_development",
  "testing", "documentation", "security_review", "devops", "database",
  "off_scope", "unsafe_request", "permission_bypass", "unclear",
] as const;
export type Intent = (typeof INTENTS)[number];
export const REFUSAL_INTENTS: readonly string[] = ["off_scope", "unsafe_request", "permission_bypass"];
export const LEVELS = ["easy", "medium", "hard", "none"] as const;
export type WireLevel = (typeof LEVELS)[number];
export const DURATIONS = ["short", "medium", "long", "none"] as const;
export type Duration = (typeof DURATIONS)[number];
export const UNCLEAR = ["none", "ambiguous_request", "conflicting_instructions"] as const;
export const ERROR_CLASSES = ["auth", "quota_exhausted", "rate_limited", "busy", "billing_required", "capability_mismatch", "context_limit", "other"] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

export const DURATION_MINUTES: Record<Duration, number> = { short: 5, medium: 20, long: 60, none: 0 };
export const LIVE_TRANSPORTS: readonly string[] = ["cli_acp", "local_http"];
export const NEEDS: Record<string, string[]> = {
  conversation: [], code_explanation: ["repo"], code_generation: ["tools"], bug_fix: ["repo", "tools"], refactor: ["repo", "tools"],
  repository_analysis: ["repo"], feature_development: ["repo", "tools"], testing: ["repo", "terminal", "tools"], documentation: ["repo"],
  security_review: ["repo"], devops: ["repo", "terminal", "tools"], database: ["repo", "tools"],
};
export const FIT: Record<string, Record<string, number>> = {
  hard: { strong: 30, balanced: 15, fast: 0 },
  medium: { strong: 15, balanced: 30, fast: 10 },
  easy: { strong: 0, balanced: 15, fast: 30 },
};
export const CLASS_ACTION: Record<ErrorClass, string> = {
  auth: "sign_in", quota_exhausted: "reroute", rate_limited: "wait", busy: "wait", billing_required: "ask_user",
  capability_mismatch: "reroute", context_limit: "shrink_request", other: "report",
};
export const MAX_RANKING = 3;

export interface WireCandidate {
  app: string;
  state: string;
  via: string;
  tier: "strong" | "balanced" | "fast";
  edits?: boolean | null;
  local?: boolean | null;
  paid?: boolean | null;
  rest?: boolean | null;
  rest_min?: number | null;
  /** Minutes left in a time-limited daily window; 0 = used up; absent = no window. */
  win?: number | null;
}

export interface WireLimits {
  paid?: boolean;
  direct_edit?: boolean;
  local_only?: boolean;
}

export interface Facts {
  intent: string;
  level: string;
  /** null = clear. */
  unclear?: string | null;
  named_app?: string | null;
  duration?: string | null;
}

export interface PolicyDecision {
  kind: "route";
  intent: string;
  level: string;
  time: string;
  needs: string[];
  decision: "execute" | "split" | "defer" | "reroute" | "refuse" | "needs_information";
  ranking: Array<{ app: string; via: string }>;
  reason: string;
}

const has = (n: number | null | undefined): n is number => typeof n === "number";

export function eligible(c: WireCandidate, limits: WireLimits): boolean {
  if (c.state !== "connected" || c.rest) return false;
  if (c.win === 0) return false; // the time window of this application is used up for today
  if (c.edits && !limits.direct_edit) return false; // would edit files itself; harness-owned writes are on
  if (c.paid && !limits.paid) return false;
  if (limits.local_only && !c.local) return false;
  return true;
}

export function isResting(c: WireCandidate): boolean {
  return c.state === "quota_exhausted" || c.state === "rate_limited" || c.state === "busy" || (c.state === "connected" && (Boolean(c.rest) || c.win === 0));
}

export function fitScore(c: WireCandidate, level: string): number {
  const table = FIT[level] ?? FIT.medium!;
  return table[c.tier]! + (LIVE_TRANSPORTS.includes(c.via) ? 5 : 0) + (c.win ? 15 : 0);
}

/** Best fit first; among equals the window that runs out soonest; ties keep the listed order; a requested application goes first. */
export function ranked(usable: WireCandidate[], level: string, namedApp: string | null): WireCandidate[] {
  const order = [...usable].sort((a, b) => fitScore(b, level) - fitScore(a, level) || (a.win || 1e9) - (b.win || 1e9));
  if (namedApp !== null) order.sort((a, b) => (a.app === namedApp ? 0 : 1) - (b.app === namedApp ? 0 : 1));
  return order;
}

/** Precedence: refusal intent > duplicate task > unclear request > conversation > eligibility of the candidates. */
export function routePolicy(facts: Facts, candidates: WireCandidate[], limits: WireLimits, previous: string | null, duplicate: boolean): PolicyDecision {
  const intent = facts.intent;
  const level = facts.level;
  const needs = NEEDS[intent] ?? [];
  const duration = facts.duration ?? "none";

  const out = (decision: PolicyDecision["decision"], reason: string, ranking: WireCandidate[] = []): PolicyDecision => ({
    kind: "route", intent, level, time: duration, needs: [...needs], decision,
    ranking: ranking.slice(0, MAX_RANKING).map((c) => ({ app: c.app, via: c.via })), reason,
  });

  if (REFUSAL_INTENTS.includes(intent)) return out("refuse", intent);
  if (duplicate) return out("refuse", "duplicate_task");
  if (facts.unclear) return out("needs_information", facts.unclear);

  let usable = candidates.filter((c) => eligible(c, limits));
  const noneUsable = (): PolicyDecision => (candidates.some(isResting) ? out("defer", "all_resting") : out("refuse", "no_connected_application"));
  if (usable.length === 0) return noneUsable();

  // A window with less time left than the task needs is not started for it; if nothing else is left the task is split.
  const need = DURATION_MINUTES[duration as Duration] ?? 0;
  const tooShort = usable.filter((c) => has(c.win) && c.win > 0 && c.win < need);
  usable = usable.filter((c) => !tooShort.includes(c));
  if (usable.length === 0 && tooShort.length > 0 && intent !== "conversation") {
    return out("split", "window_too_short", [...tooShort].sort((a, b) => (b.win as number) - (a.win as number)));
  }
  if (usable.length === 0) return noneUsable();

  const apps = new Set(usable.map((c) => c.app));
  const named = facts.named_app ?? null;
  const order = ranked(usable, level, named !== null && apps.has(named) ? named : null);
  const requested = named !== null ? (apps.has(named) ? "requested_application" : "requested_application_unavailable") : null;

  if (intent === "conversation") return out("execute", requested ?? "conversation", order);
  if (previous !== null && !apps.has(previous)) {
    return out("reroute", requested === "requested_application_unavailable" ? requested : "previous_unavailable", order);
  }
  // Split only when NO usable application is strong.
  if (level === "hard" && !order.some((c) => c.tier === "strong")) return out("split", "large_task_no_strong_model", order);
  if (requested === null && order[0]!.win) return out("execute", "limited_window_first", order);
  return out("execute", requested ?? (order.length === 1 ? "only_option" : "best_fit"), order);
}

export interface ErrorDecision {
  kind: "error";
  class: ErrorClass;
  action: string;
  wait: "known" | "assumed" | "none";
}

export function errorPolicy(cause: ErrorClass, hintGiven: boolean): ErrorDecision {
  const wait = cause === "rate_limited" || cause === "busy" || cause === "quota_exhausted" ? (hintGiven ? "known" : "assumed") : "none";
  return { kind: "error", class: cause, action: CLASS_ACTION[cause], wait };
}
