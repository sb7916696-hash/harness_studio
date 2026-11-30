/**
 * The routing brain: asks the Gateway's decision model for FACTS about a request, then applies the deterministic
 * policy (policy.ts) to turn them into a decision. The wire shape lives in decision-wire.ts; the policy in policy.ts.
 */
import type { ModelCandidate } from "../router/models.js";
import { OpenClawError, type OpenClawClient } from "./client.js";
import { buildErrorArgs, buildRouteArgs, parseErrorClass, parseRouteFacts, TOOL_NAME, RUBRIC_VERSION, type ErrorWireInput } from "./decision-wire.js";
import { guardFacts, overrideNote, type GuardOutcome } from "./guard.js";
import { errorPolicy, routePolicy, type ErrorDecision, type Facts, type PolicyDecision, type WireCandidate, type WireLimits } from "./policy.js";

export { RUBRIC_VERSION };

/**
 * The Gateway answers HTTP 400 "Agent <id> has not completed startup inspection" or connection/network
 * errors while booting up in the background (which can take 30-90s).
 * That is "not ready yet", not a failure of the brain: the caller polls and uses the rule router meanwhile.
 */
export function isStartingError(err: unknown): boolean {
  if (err instanceof OpenClawError && err.kind === "http" && err.status === 400 && /startup inspection/i.test(err.message)) {
    return true;
  }
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  if (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("connect econnrefused") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway not ready") ||
    msg.includes("socket hang up") ||
    msg.includes("etimedout")
  ) {
    return true;
  }
  if (err instanceof OpenClawError && (err.kind === "network" || err.status === 502 || err.status === 503)) {
    return true;
  }
  return false;
}

export interface BrainState {
  limits: WireLimits;
  /** The application that did the previous task of this conversation, if any. */
  previous?: string | null;
  duplicate?: boolean;
}

export interface BrainResult {
  /** The facts the policy used: the model's, or (guard) the neutral ones that replace a refusal the request does not back. */
  facts: Facts;
  decision: PolicyDecision;
  latencyMs: number;
  /** Set when the model's refusal intent was overruled because the request text has no matching cue (guard.ts). */
  guard?: GuardOutcome;
  /** What the model itself said, when the guard changed it. */
  modelFacts?: Facts;
}

export interface DecideOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * `decision_evaluate` through /tools/invoke with typed Choice questions, then the policy.
 * Throws OpenClawError / DecisionWireError on any failure: the caller falls back to the rule-based router.
 */
export async function openClawDecide(client: OpenClawClient, request: string, candidates: WireCandidate[], state: BrainState, opts: DecideOptions = {}): Promise<BrainResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const apps = candidates.map((c) => c.app);
  const args = buildRouteArgs({ request, apps });
  const result = await client.invokeTool(TOOL_NAME, args, { ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal !== undefined ? { signal: opts.signal } : {}) });
  const modelFacts = parseRouteFacts(result, apps);
  // A refusal the request text does not back is a mistake of the model: the rules decide, and the reason says so (guard.ts).
  const { facts, overruled } = guardFacts(request, modelFacts);
  const policy = routePolicy(facts, candidates, state.limits, state.previous ?? null, state.duplicate === true);
  if (overruled === null) return { facts, decision: policy, latencyMs: now() - started };
  const decision: PolicyDecision = { ...policy, reason: policy.reason + "; " + overrideNote(overruled) };
  return { facts, decision, latencyMs: now() - started, guard: { overruledIntent: overruled, baseReason: policy.reason }, modelFacts };
}

/** Classifies a provider error with the decision model, then applies the error policy (the wait is "known" only if the provider said when). */
export async function openClawClassifyError(client: OpenClawClient, error: ErrorWireInput & { hintGiven?: boolean }, opts: DecideOptions = {}): Promise<ErrorDecision & { latencyMs: number }> {
  const now = opts.now ?? Date.now;
  const started = now();
  const result = await client.invokeTool(TOOL_NAME, buildErrorArgs(error), { ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal !== undefined ? { signal: opts.signal } : {}) });
  const cls = parseErrorClass(result);
  return { ...errorPolicy(cls, error.hintGiven === true), latencyMs: now() - started };
}

function viaOf(c: ModelCandidate): string {
  if (c.kind === "direct") return "local_http";
  if (c.kind === "agent") return "cli_headless";
  switch (c.way.transport) {
    case "CLI-ACP": return "cli_acp";
    case "LOCAL-HTTP": return "local_http";
    case "MCP-SERVER": return "mcp_server";
    case "PTY": return "pty";
    default: return "cli_headless";
  }
}

export function appOf(c: ModelCandidate): string {
  if (c.kind === "direct") return c.model.providerId;
  if (c.kind === "cli-text") return c.agentId;
  return c.key.replace(/#whole$/, "").split("/")[0]!;
}

/**
 * The router's ranked queue as policy candidates, one per APPLICATION (the best-ranked model of each). The queue has already
 * passed the harness's own checks (connected, not resting, paid/local/direct-edit limits), so each is "connected".
 */
export function toWireCandidates(queue: ModelCandidate[], winMinutes: (app: string) => number | undefined = () => undefined): WireCandidate[] {
  const seen = new Set<string>();
  const out: WireCandidate[] = [];
  for (const c of queue) {
    const app = appOf(c);
    if (seen.has(app)) continue;
    seen.add(app);
    const win = c.kind === "direct" ? undefined : winMinutes(app);
    out.push({
      app,
      state: "connected",
      via: viaOf(c),
      tier: c.tier,
      ...(c.kind === "direct" ? { local: c.model.local, paid: !c.model.free && !c.model.local } : {}),
      ...(c.kind === "cli-text" && c.acts ? { edits: true } : c.kind === "agent" ? { edits: true } : {}),
      ...(win !== undefined ? { win } : {}),
    });
  }
  return out;
}
