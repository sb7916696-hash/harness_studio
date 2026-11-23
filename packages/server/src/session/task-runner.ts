/**
 * Task runner (Phase 8 + 9): the orchestration around one routed task, with every effect injected so it is tested
 * with simulated quota fixtures and never touches a real app or paid quota.
 *
 *   analyse -> rank -> pick (minimum level, quota fit) -> build the prompt (version + hash) -> take the workspace
 *   lease -> run -> monitor/checkpoint -> on exhaustion: record the real failure, check the old session, collect
 *   completed output, stop the old session safely, pick the next eligible candidate (3 fallback tiers + downgrade
 *   policy) and continue ONLY the unfinished work -> verify -> COMPLETED only after verification.
 *
 * It extends the existing router (ranking.ts, quota-policy.ts, window-scheduler.ts); it does not replace it.
 */
import { analyzeTask, reconcileBrain, type BrainOpinion, type TaskAnalysis } from "../router/task-analysis.js";
import { buildTaskPrompt, type BuiltPrompt } from "../router/prompt-builder.js";
import { selectForTask, type RankedCandidate } from "../router/ranking.js";
import { checkFit, estimateUsage, restKeyFor, scopeOfFailure, type QuotaLedger, type QuotaScope, type QuotaSnapshot, type ScopedFailure } from "../router/quota-policy.js";
import { buildContinuity, planFallback, renderContinuity, type ContinuityPayload, type FallbackCandidate, type FallbackPlan } from "../router/fallback.js";
import type { Availability } from "../router/availability.js";
import { TaskStateError, type TaskStatus, type TaskStore, type VerificationStatus } from "./task-state.js";

export interface Identity {
  appId: string;
  providerId: string;
  modelId: string | null;
  connection: string;
}

export interface AttemptProgress {
  completed?: string[];
  remaining?: string[];
  fileChanges?: Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>;
  diffs?: Array<{ path: string; diff: string }>;
  tests?: Array<{ command: string; result: "passed" | "failed" }>;
  sessionId?: string | null;
}

export type AttemptOutcome =
  | ({ status: "completed"; output: string } & AttemptProgress)
  | ({ status: "exhausted" | "failed"; output: string; failure: { state?: Availability | "failed"; detail: string; resetAt?: number | null; proactive?: boolean } } & AttemptProgress);

export interface AttemptControl {
  /** True once a known limit ends within the safety margin: the executor should save progress and stop. */
  checkpointDue(): boolean;
  /** Save what is done so far (idempotent). Throws if the lease was lost. */
  progress(p: AttemptProgress): void;
  signal: AbortSignal;
}

export interface RunnerDeps {
  store: TaskStore;
  ledger: QuotaLedger;
  now: () => number;
  /** The ranked candidates for this analysis (router/ranking.ts rankWithExplanation or a fixture). */
  rank: (analysis: TaskAnalysis) => Promise<RankedCandidate[]>;
  identify: (c: { key: string; kind: string }) => Identity;
  /** Runs the prompt on the candidate. Must call `ctl.progress` as it works and stop when `ctl.checkpointDue()`. */
  run: (req: { taskId: string; attemptId: string; candidate: RankedCandidate; prompt: string; remaining: string[]; ctl: AttemptControl }) => Promise<AttemptOutcome>;
  /** The project's own check (session/verify-turn.ts in production). */
  verify: (workspace: string, taskId: string) => Promise<{ status: VerificationStatus; command: string | null; detail: string }>;
  /** Whether the failed attempt's session is still active (so output can be collected and it can be stopped). */
  sessionStatus?: (sessionId: string) => Promise<"live" | "expired" | "closed" | "unknown">;
  stopSession?: (sessionId: string) => Promise<void>;
  /** Sets a model / provider / app aside (Router.rest). */
  rest?: (key: string, ms: number, reason: string, state?: Availability) => void;
  /** Diffs and the like are supplied by the executor via progress; this reads the lease fence for the continuity payload. */
  safetyMarginMs?: number;
  maxAttempts?: number;
  repairRounds?: number;
}

export interface TaskRunInput {
  taskId?: string;
  workspace: string;
  request: string;
  /** The brain's opinion, reconciled by the rules (analysis may ignore it). */
  brain?: BrainOpinion | null;
  projectContext?: string;
  verifyCommand?: string | null;
  /** Estimated duration/usage override. */
  estimate?: Partial<{ minutes: number; requests: number; tokens: number }>;
  /** The user approved a lower-quality continuation (recorded, never assumed). */
  approvedDowngrade?: boolean;
  signal?: AbortSignal;
}

export interface TaskRunResult {
  taskId: string;
  status: TaskStatus;
  message: string;
  analysis: TaskAnalysis;
  prompt: BuiltPrompt;
  attempts: number;
  /** The plan that is waiting for approval, when status is AWAITING_APPROVAL. */
  pendingApproval?: FallbackPlan | { kind: "below-minimum"; label: string };
  continuity?: ContinuityPayload;
  log: string[];
}

const SCOPE_OF_SUBJECTS = (id: Identity, key: string): Array<{ scope: QuotaScope; subject: string }> => [
  { scope: "application", subject: id.appId },
  { scope: "provider", subject: id.providerId },
  { scope: "model", subject: key },
];

export class TaskRunner {
  constructor(private readonly deps: RunnerDeps) {}

  private snapshots(id: Identity, key: string): QuotaSnapshot[] {
    return SCOPE_OF_SUBJECTS(id, key).map((s) => this.deps.ledger.snapshot(s.scope, s.subject, this.deps.now()));
  }

  async run(input: TaskRunInput): Promise<TaskRunResult> {
    const d = this.deps;
    const log: string[] = [];
    let analysis = analyzeTask(input.request);
    if (input.brain !== undefined && input.brain !== null) analysis = reconcileBrain(analysis, input.brain);
    if (analysis.brain !== undefined) log.push(analysis.brain.note);
    const usage = estimateUsage(analysis.complexity, input.estimate);
    const prompt = buildTaskPrompt(analysis, { ...(input.projectContext !== undefined ? { projectContext: input.projectContext } : {}), ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}) });
    const rec = d.store.createTask({ ...(input.taskId !== undefined ? { taskId: input.taskId } : {}), workspace: input.workspace, request: input.request, objective: analysis.objective, complexity: analysis.complexity, remaining: [analysis.objective] });
    const taskId = rec.taskId;
    d.store.addEvent(taskId, "analysis:" + taskId, "analysis", null, { complexity: analysis.complexity, minLevel: analysis.minLevel, critical: analysis.critical, source: analysis.source, promptHash: prompt.hash, promptVersion: prompt.version });
    let lastContinuity: ContinuityPayload | undefined;
    const base = (status: TaskStatus, message: string, extra: Partial<TaskRunResult> = {}): TaskRunResult => ({ taskId, status, message, analysis, prompt, attempts: d.store.get(taskId)!.attempts.length, log, ...(lastContinuity !== undefined ? { continuity: lastContinuity } : {}), ...extra });

    const aborted = (): boolean => input.signal?.aborted === true;
    const tried = new Set<string>();
    let continuation = "";
    const approvedDowngrade = input.approvedDowngrade === true;
    let repairs = 0;
    let repairText = "";
    let lastPick: RankedCandidate | null = null;
    const maxAttempts = d.maxAttempts ?? 6;

    for (let n = 0; n < maxAttempts; n++) {
      if (aborted()) {
        d.store.cancel(taskId);
        return base("CANCELLED", "stopped by the user");
      }
      // ---- pick ----
      const ranked = (await d.rank(analysis)).filter((c) => !tried.has(c.key) || repairText !== "");
      const withFit = ranked.map((c) => {
        const id = d.identify(c);
        const fit = checkFit(this.snapshots(id, c.key), usage, d.now(), { ...(d.safetyMarginMs !== undefined ? { safetyMarginMs: d.safetyMarginMs } : {}) });
        return { c, id, fit };
      });
      for (const w of withFit) if (w.fit.fit === "no") log.push("skipped " + w.c.key + ": " + w.fit.blockers.join("; "));
      let pick: { c: RankedCandidate; id: Identity; fit: ReturnType<typeof checkFit> } | null = null;
      if (repairText !== "" && lastPick !== null) { const key: string = (lastPick as RankedCandidate).key; pick = withFit.find((w) => w.c.key === key) ?? null; }
      if (pick === null && n === 0) {
        const fitting = withFit.filter((w) => w.fit.fit !== "no").map((w) => w.c);
        const sel = selectForTask(fitting, { analysis, estimatedMinutes: usage.minutes });
        log.push(sel.message);
        if (sel.chosen === null) {
          if (sel.needsApproval && !approvedDowngrade) {
            d.store.awaitApproval(taskId, sel.message);
            return base("AWAITING_APPROVAL", sel.message, { pendingApproval: { kind: "below-minimum", label: sel.bestBelowMinimum!.label } });
          }
          if (sel.needsApproval && approvedDowngrade && !analysis.critical) {
            pick = withFit.find((w) => w.c.key === sel.bestBelowMinimum!.key) ?? null;
          } else {
            d.store.suspend(taskId, sel.message);
            return base("SUSPENDED", sel.message);
          }
        } else pick = withFit.find((w) => w.c.key === sel.chosen!.key) ?? null;
      } else if (pick === null) {
        const failedAttempt = d.store.get(taskId)!.attempts.at(-1)!;
        const failedKey = lastPick?.key ?? failedAttempt.app + "/" + (failedAttempt.model ?? "default");
        const cands: FallbackCandidate[] = withFit.map((w) => ({ key: w.c.key, appId: w.id.appId, providerId: w.id.providerId, modelId: w.id.modelId, level: w.c.level, available: w.c.explain.rest === null && w.c.explain.windowMin !== 0, ...(w.c.explain.rest !== null ? { unavailableReason: "resting: " + w.c.explain.rest.reason } : {}), quotaFit: w.fit.fit }));
        const failedCand = lastPick;
        const plan = planFallback(
          { appId: failedAttempt.app, providerId: failedAttempt.provider, modelId: failedAttempt.model, level: failedCand?.level ?? analysis.complexity, scope: (failedAttempt.failure?.scope as QuotaScope | undefined) ?? "application", reason: failedAttempt.failure?.reason ?? "failed" },
          cands,
          { minLevel: analysis.minLevel, plannedLevel: analysis.complexity, critical: analysis.critical },
          { approvedDowngrade, excluded: [...tried, failedKey] },
        );
        log.push(...plan.why);
        if (plan.kind === "none") {
          d.store.suspend(taskId, "no eligible fallback: " + plan.why.at(-1));
          return base("SUSPENDED", "No eligible candidate can continue the task; its state is saved and it can be resumed later.", { ...(lastContinuity !== undefined ? { continuity: lastContinuity } : {}) });
        }
        d.store.recordFallback(taskId, { fromAttempt: failedAttempt.attemptId, tier: plan.kind === "switch" ? plan.tier : "downgrade", from: failedKey, to: plan.to.key, reason: failedAttempt.failure?.reason ?? "failed", continuityHash: lastContinuity?.hash ?? null });
        if (plan.kind === "needs-approval") {
          d.store.awaitApproval(taskId, plan.why.at(-1) ?? "approval needed");
          return base("AWAITING_APPROVAL", "A lower-quality candidate is the only option; approval is needed before the task continues.", { pendingApproval: plan, ...(lastContinuity !== undefined ? { continuity: lastContinuity } : {}) });
        }
        pick = withFit.find((w) => w.c.key === plan.to.key) ?? null;
      }
      if (pick === null) {
        d.store.suspend(taskId, "the chosen candidate is no longer available");
        return base("SUSPENDED", "The chosen candidate is no longer available.");
      }
      lastPick = pick.c;
      tried.add(pick.c.key);
      const task = d.store.get(taskId)!;

      // ---- begin (lease) ----
      let began;
      try {
        began = d.store.beginAttempt(taskId, { idempotencyKey: taskId + ":" + n + ":" + pick.c.key + (repairText !== "" ? ":repair" + repairs : ""), app: pick.id.appId, provider: pick.id.providerId, model: pick.id.modelId, effort: pick.c.explain.effort, connectionMethod: pick.id.connection, quota: this.snapshots(pick.id, pick.c.key).map((s) => ({ scope: s.scope, subject: s.subject, evidence: s.evidence, remainingRequests: s.remainingRequests, remainingTokens: s.remainingTokens, resetAt: s.resetAt, exhausted: s.exhausted, observedAt: s.observedAt })), promptVersion: prompt.version, promptHash: prompt.hash });
      } catch (e) {
        if (e instanceof TaskStateError && e.code === "lease-held") return base(d.store.displayStatus(taskId), "Refused: " + e.message + ". No second execution was started.");
        throw e;
      }
      if (began.duplicate) return base(d.store.displayStatus(taskId), "This attempt was already started; nothing was run twice.");
      const attempt = began.attempt;
      d.ledger.sessionOpened("application", pick.id.appId, attempt.attemptId);
      log.push("attempt " + (n + 1) + ": " + pick.c.label + " (level " + pick.c.level + ")");

      // ---- run with monitoring ----
      const sendText = repairText !== "" ? buildTaskPrompt(analysis, { continuation: repairText, ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}) }).text : continuation !== "" ? buildTaskPrompt(analysis, { continuation, ...(input.projectContext !== undefined ? { projectContext: input.projectContext } : {}) }).text : prompt.text;
      const fit = pick.fit;
      const ctl: AttemptControl = {
        checkpointDue: () => fit.checkpointBy !== null && d.now() >= fit.checkpointBy,
        progress: (p) => d.store.checkpoint(taskId, attempt.attemptId, { ...(p.completed !== undefined ? { completed: p.completed } : {}), ...(p.remaining !== undefined ? { remaining: p.remaining } : {}), ...(p.fileChanges !== undefined ? { fileChanges: p.fileChanges } : {}), ...(p.tests !== undefined ? { tests: p.tests } : {}), ...(p.sessionId !== undefined ? { sessionId: p.sessionId } : {}) }),
        signal: input.signal ?? new AbortController().signal,
      };
      let outcome: AttemptOutcome;
      d.ledger.record("application", pick.id.appId, d.now(), { requests: 1 });
      d.ledger.record("model", pick.c.key, d.now(), { requests: 1 });
      try {
        outcome = await d.run({ taskId, attemptId: attempt.attemptId, candidate: pick.c, prompt: sendText, remaining: [...task.remaining], ctl });
      } catch (e) {
        outcome = { status: "failed", output: "", failure: { state: "failed", detail: (e as Error).message } };
      }
      d.ledger.sessionClosed("application", pick.id.appId, attempt.attemptId);
      // Collect whatever was completed, even from a failed attempt (idempotent merge).
      try {
        d.store.checkpoint(taskId, attempt.attemptId, { ...(outcome.completed !== undefined ? { completed: outcome.completed } : {}), ...(outcome.remaining !== undefined ? { remaining: outcome.remaining } : {}), ...(outcome.fileChanges !== undefined ? { fileChanges: outcome.fileChanges } : {}), ...(outcome.tests !== undefined ? { tests: outcome.tests } : {}), ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}) });
      } catch { /* lease lost: nothing more may be written by this execution */ }
      if (aborted()) {
        d.store.endAttempt(taskId, attempt.attemptId, { state: "STOPPED" });
        return base("CANCELLED", "stopped by the user");
      }

      if (outcome.status === "completed") {
        d.store.endAttempt(taskId, attempt.attemptId, { state: "COMPLETED" });
        const v = await d.verify(task.workspace, taskId);
        const status = d.store.verify(taskId, v);
        if (status === "FAILED" && repairs < (d.repairRounds ?? 2)) {
          // Same session, same executor: the failure goes back as the next step (existing repair-loop behaviour).
          repairs++;
          repairText = "Verification failed: " + (v.command ?? "check") + ". " + v.detail.slice(0, 1500) + "\nFix it. Change only what the failure points at.";
          log.push("verification failed; repair round " + repairs);
          d.store.addEvent(taskId, "repair:" + repairs, "repair-round", attempt.attemptId, { round: repairs });
          continue;
        }
        repairText = "";
        return base(status, status === "COMPLETED" ? "Done and verified." : status === "NEEDS_REVIEW" ? "Finished, but nothing could verify the change: it needs review." : "Verification failed after the repair rounds.");
      }

      // ---- exhaustion / failure ----
      const failure = outcome.failure;
      const scoped: ScopedFailure = scopeOfFailure({ state: failure.state, detail: failure.detail, resetAt: failure.resetAt ?? null });
      log.push("failure: " + scoped.scope + " scope: " + failure.detail);
      if (failure.state === "QUOTA_EXHAUSTED" || failure.state === "RATE_LIMITED" || failure.state === "BILLING_REQUIRED" || failure.proactive === true) {
        const subject = scoped.scope === "model" ? pick.c.key : scoped.scope === "provider" || scoped.scope === "account" || scoped.scope === "api-key" ? pick.id.providerId : pick.id.appId;
        d.ledger.markExhausted(scoped.scope, subject, d.now(), failure.resetAt ?? null);
      }
      const restKey = restKeyFor(scoped, { appId: pick.id.appId, modelKey: pick.c.key });
      if (restKey !== null) d.rest?.(restKey, failure.resetAt !== undefined && failure.resetAt !== null ? Math.max(60_000, failure.resetAt - d.now()) : 60 * 60_000, scoped.reason, failure.state === "failed" || failure.state === undefined ? undefined : failure.state);
      // Is the old session still active? If so collect from it and stop it; never leave it running.
      const sid = d.store.get(taskId)!.attempts.find((a) => a.attemptId === attempt.attemptId)?.sessionId ?? outcome.sessionId ?? null;
      let sessionStatus: "live" | "expired" | "closed" | "unknown" = "unknown";
      if (sid !== null && d.sessionStatus !== undefined) sessionStatus = await d.sessionStatus(sid);
      if (sid !== null && sessionStatus === "live") {
        try {
          await d.stopSession?.(sid);
          log.push("stopped the old session " + sid);
        } catch (e) {
          log.push("could not stop the old session " + sid + ": " + (e as Error).message);
        }
      }
      d.store.endAttempt(taskId, attempt.attemptId, { state: outcome.status === "exhausted" ? "EXHAUSTED" : "FAILED", failure: { scope: scoped.scope, reason: failure.detail, ...(failure.state !== undefined ? { state: failure.state } : {}) } });
      const after = d.store.get(taskId)!;
      const q = after.attempts.find((a) => a.attemptId === attempt.attemptId)!;
      lastContinuity = buildContinuity({ taskId, originalRequest: input.request, approvedPrompt: { text: prompt.text, hash: prompt.hash, version: prompt.version }, objective: analysis.objective, completed: [...after.completed], remaining: [...after.remaining], fileChanges: [...after.fileChanges], diffs: outcome.diffs ?? [], tests: after.tests.map((t) => ({ command: t.command, result: t.result })), sessionState: { sessionId: sid, sessionStatus: sessionStatus, checkpointId: null }, failed: { appId: q.app, providerId: q.provider, modelId: q.model, scope: scoped.scope, reason: failure.detail }, workspace: { path: after.workspace, leaseFence: q.leaseFence } });
      continuation = renderContinuity(lastContinuity);
      repairText = "";
      if (n === maxAttempts - 1) break;
    }
    d.store.suspend(taskId, "attempt limit reached");
    return base("SUSPENDED", "Stopped after " + (d.maxAttempts ?? 6) + " attempts; the state is saved.", { ...(lastContinuity !== undefined ? { continuity: lastContinuity } : {}) });
  }
}

