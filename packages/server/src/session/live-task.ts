/**
 * The live session path's use of the persistent task state (session/task-state.ts): every ROUTED turn is one task with one attempt.
 * The router still runs the model call (ModelRouter.run keeps its own in-turn fallback); this records what happened so the task
 * has an id, an attempt, a workspace lease (never two routed turns writing one workspace), the app/model the router really used,
 * its fallback history, and a final verification. RUNNING exists only while the turn is live; COMPLETED only after verification.
 */
import crypto from "node:crypto";
import { analyzeTask } from "../router/task-analysis.js";
import type { Decision } from "../router/router.js";
import type { RouteAttemptFailure, RouteLive } from "../router/models.js";
import { buildContinuity, renderContinuity } from "../router/fallback.js";
import type { TaskRecord, TaskStore } from "./task-state.js";
import { TaskStateError } from "./task-state.js";
import type { VerifyResult } from "../router/verify.js";

const HEARTBEAT_MS = 30_000;

export type LiveTaskStart = { ok: true; task: LiveTask } | { ok: false; reason: string };

export class LiveTask implements RouteLive {
  private timer: NodeJS.Timeout | null = null;
  private ended = false;
  private progress: (() => Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>) | null = null;
  private attemptNo = 1;
  private sessionId = "";
  private turnId = "";
  /** Candidates whose failure the router reported itself (attemptFailed): noteDecisions does not record them a second time. */
  private readonly hooked = new Set<string>();
  private approved = false;
  private intentRepairs = 0;
  private resumeCont: { text: string; hash: string } | null = null;
  private diffFn: (() => Array<{ path: string; diff: string }>) | null = null;
  private readonly verifyFailures: string[] = [];
  /** Called when the turn stops for the user's approval (the session stream shows it). */
  onApproval: ((info: { taskId: string; note: string }) => void) | null = null;

  private constructor(
    private readonly store: TaskStore,
    readonly taskId: string,
    private attemptId: string,
    private readonly workspace: string,
    private executionId: string,
    private fenceTok: number,
  ) {}

  /** Begins the task and its attempt, taking the workspace lease. Refuses (never queues) when another execution holds the workspace. */
  static begin(store: TaskStore, input: { workspace: string; request: string; sessionId: string; turnId: string }): LiveTaskStart {
    try {
      const analysis = analyzeTask(input.request);
      const rec = store.createTask({ taskId: "task_" + input.sessionId.slice(-8) + "_" + input.turnId.slice(-10), workspace: input.workspace, request: input.request, objective: analysis.objective, complexity: analysis.complexity, remaining: [analysis.objective] });
      store.addEvent(rec.taskId, "analysis:" + rec.taskId, "analysis", null, { complexity: analysis.complexity, minLevel: analysis.minLevel, critical: analysis.critical, source: analysis.source });
      const hash = crypto.createHash("sha256").update(input.request).digest("hex");
      const { attempt } = store.beginAttempt(rec.taskId, { idempotencyKey: input.sessionId + ":" + input.turnId, app: "router", provider: "router", model: null, sessionId: input.sessionId, connectionMethod: "router", promptVersion: "live-turn/1", promptHash: hash });
      const lease = store.leaseOf(rec.workspace);
      const task = new LiveTask(store, rec.taskId, attempt.attemptId, rec.workspace, attempt.executionId, lease?.fence ?? 0);
      task.sessionId = input.sessionId;
      task.turnId = input.turnId;
      task.timer = setInterval(() => {
        try {
          store.heartbeat(task.workspace, task.executionId, task.fenceTok);
        } catch { /* a lost lease ends at finish(); the turn itself is not stopped from here */ }
      }, HEARTBEAT_MS);
      task.timer.unref();
      return { ok: true, task };
    } catch (e) {
      if (e instanceof TaskStateError && e.code === "lease-held") return { ok: false, reason: e.message };
      // Task bookkeeping must never stop a user's turn: any other failure runs the turn untracked.
      return { ok: true, task: LiveTask.untracked() };
    }
  }

  /**
   * Continues an existing task (POST /api/tasks/:id/resume or /approve): a new attempt on the SAME task, taking the workspace lease
   * (refused, never queued, when another execution holds it), starting from a continuation built from the saved record: only the
   * remaining work, with the files and tests already done. `approved` carries the user's approval of a lower-quality continuation.
   */
  static resume(store: TaskStore, input: { taskId: string; sessionId: string; turnId: string; approved: boolean }): LiveTaskStart {
    const rec = store.get(input.taskId);
    if (rec === undefined) return { ok: false, reason: "no such task" };
    const r = store.recoverable(input.taskId);
    if (!r.ok) return { ok: false, reason: r.reason };
    try {
      const last = rec.attempts.at(-1);
      const analysis = analyzeTask(rec.request);
      const remaining = rec.remaining.length > 0 ? rec.remaining : [analysis.objective];
      const payload = buildContinuity({
        taskId: rec.taskId, originalRequest: rec.request, approvedPrompt: { text: "", hash: last?.promptHash ?? "", version: last?.promptVersion ?? "" }, objective: rec.objective,
        completed: [...rec.completed], remaining: [...remaining], fileChanges: [...rec.fileChanges], diffs: [], tests: rec.tests.map((t) => ({ command: t.command, result: t.result })),
        sessionState: { sessionId: last?.sessionId ?? null, sessionStatus: "unknown" },
        failed: { appId: last?.app ?? "unknown", providerId: last?.provider ?? "unknown", modelId: last?.model ?? null, scope: "application", reason: (rec.note ?? last?.failure?.reason ?? "the task was " + rec.status.toLowerCase()).slice(0, 200) },
        workspace: { path: rec.workspace, leaseFence: null },
      });
      const { attempt } = store.beginAttempt(rec.taskId, { idempotencyKey: input.sessionId + ":" + input.turnId + ":resume", app: "router", provider: "router", model: null, sessionId: input.sessionId, connectionMethod: "router", promptVersion: "live-turn/1", promptHash: payload.hash });
      store.addEvent(rec.taskId, "resumed:" + attempt.attemptId, "resumed", attempt.attemptId, { from: rec.status, approved: input.approved, remaining: remaining.length, continuityHash: payload.hash });
      const lease = store.leaseOf(rec.workspace);
      const task = new LiveTask(store, rec.taskId, attempt.attemptId, rec.workspace, attempt.executionId, lease?.fence ?? 0);
      task.sessionId = input.sessionId;
      task.turnId = input.turnId;
      task.approved = input.approved;
      task.resumeCont = { text: renderContinuity(payload), hash: payload.hash };
      task.timer = setInterval(() => {
        try {
          store.heartbeat(task.workspace, task.executionId, task.fenceTok);
        } catch { /* a lost lease ends at finish() */ }
      }, HEARTBEAT_MS);
      task.timer.unref();
      return { ok: true, task };
    } catch (e) {
      if (e instanceof TaskStateError) return { ok: false, reason: e.message };
      return { ok: false, reason: (e as Error).message };
    }
  }

  private static untracked(): LiveTask {
    const noop = { addEvent: () => true, annotateAttempt: () => undefined, checkpoint: () => undefined, beginAttempt: () => { throw new Error("untracked"); }, awaitApproval: () => undefined, suspend: () => undefined, leaseOf: () => undefined, recordFallback: () => undefined, endAttempt: () => undefined, verify: () => "COMPLETED", heartbeat: () => undefined, cancel: () => undefined, get: () => undefined } as unknown as TaskStore;
    const t = new LiveTask(noop, "untracked", "untracked", "", "", 0);
    t.ended = true;
    return t;
  }

  /** The turn's file changes so far (the checkpoint marks), supplied by the session. */
  setProgress(fn: () => Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>): void {
    this.progress = fn;
  }

  fileChanges(): Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }> | null {
    try {
      return this.progress === null ? null : this.progress();
    } catch {
      return null;
    }
  }

  setDiffs(fn: () => Array<{ path: string; diff: string }>): void {
    this.diffFn = fn;
  }

  diffs(): Array<{ path: string; diff: string }> | null {
    try {
      return this.diffFn === null ? null : this.diffFn();
    } catch {
      return null;
    }
  }

  /** The task and the attempt that is current now (fallbacks start new attempts): what RLVR trajectories are keyed by. */
  ids(): { taskId: string; attemptId: string } | null {
    return this.taskId === "untracked" ? null : { taskId: this.taskId, attemptId: this.attemptId };
  }

  approvedDowngrade(): boolean {
    return this.approved;
  }

  resumeContinuity(): { text: string; hash: string } | null {
    return this.resumeCont;
  }

  /** The harness's verification failed in this turn (a repair round is starting): its text is remaining work for any executor that takes over. */
  noteVerificationFailure(text: string): void {
    const t = ("Fix the failing verification: " + text.replace(/\s+/g, " ").trim()).slice(0, 600);
    if (!this.verifyFailures.includes(t)) this.verifyFailures.push(t);
    if (!this.ended) {
      try {
        this.store.addRemaining(this.taskId, t);
      } catch { /* bookkeeping only */ }
    }
  }

  extraRemaining(): string[] {
    return [...this.verifyFailures];
  }

  fence(): number | null {
    return this.fenceTok;
  }

  /** RouteLive: the router is about to send the prompt to a candidate. Records the app, model and the prompt version and hash that were really sent. */
  /** Told of every app and model the router tries, so the chat can show what is running. */
  onAttempt?: (a: { appId: string; modelId: string | null; transport: string }) => void;

  attemptStarted(a: Parameters<RouteLive["attemptStarted"]>[0]): void {
    this.onAttempt?.({ appId: a.appId, modelId: a.modelId, transport: a.transport });
    if (this.ended) return;
    try {
      this.store.annotateAttempt(this.taskId, this.attemptId, {
        app: a.appId, provider: a.appId, model: a.modelId, connectionMethod: a.transport, promptVersion: a.promptVersion, promptHash: a.promptHash,
        quota: a.quota.map((s) => ({ scope: s.scope, subject: s.subject, evidence: s.evidence, remainingRequests: s.remainingRequests, remainingTokens: s.remainingTokens, resetAt: s.resetAt, exhausted: s.exhausted, observedAt: s.observedAt })),
      });
    } catch { /* bookkeeping only */ }
  }

  /**
   * RouteLive: the attempt ended without answering. In this order, with no await in between (so no other execution can take the
   * workspace lease): save a checkpoint, record the fallback, end the attempt, and start the next one when a candidate takes over.
   */
  attemptFailed(f: RouteAttemptFailure): void {
    if (this.ended) return;
    this.hooked.add(f.key);
    try {
      if (f.continuity !== null) this.store.checkpoint(this.taskId, this.attemptId, { completed: f.continuity.completed, remaining: f.continuity.remaining, fileChanges: f.continuity.fileChanges, tests: f.continuity.tests, sessionId: this.sessionId });
      this.store.recordFallback(this.taskId, { fromAttempt: this.attemptId, tier: f.tier, from: f.key, to: f.to, reason: f.state + ": " + f.reason.slice(0, 160) + " (" + f.scope + " scope)", continuityHash: f.continuity?.hash ?? null });
      this.store.endAttempt(this.taskId, this.attemptId, { state: f.exhausted ? "EXHAUSTED" : "FAILED", failure: { scope: f.scope, reason: f.reason.slice(0, 200), state: f.state } });
      if (f.to === null) return;
      this.attemptNo += 1;
      const [app, ...rest] = f.to.split("/");
      const { attempt } = this.store.beginAttempt(this.taskId, { idempotencyKey: this.sessionId + ":" + this.turnId + ":" + this.attemptNo, app: app ?? f.to, provider: app ?? f.to, model: rest.join("/") || null, sessionId: this.sessionId, connectionMethod: "router", promptVersion: "pending", promptHash: "pending" });
      this.attemptId = attempt.attemptId;
      this.executionId = attempt.executionId;
      this.fenceTok = this.store.leaseOf(this.workspace)?.fence ?? this.fenceTok;
    } catch { /* bookkeeping only */ }
  }

  /** RouteLive: a same-agent repair round (intent-only or empty reply) started on the current attempt. Recorded as its own event, with the prompt's version and sha256. */
  repairRound(r: Parameters<NonNullable<RouteLive["repairRound"]>>[0]): void {
    if (this.ended) return;
    this.intentRepairs += 1;
    try {
      this.store.addEvent(this.taskId, "repair-intent:" + this.attemptId + ":" + r.round, "repair-round", this.attemptId, { round: r.round, of: r.max, kind: r.kind, sameAgent: true, key: r.key, app: r.appId, model: r.modelId, missing: r.missing.slice(0, 300), promptVersion: r.promptVersion, promptHash: r.promptHash });
    } catch { /* bookkeeping only */ }
  }

  private question: string | null = null;

  /** Same-agent repair rounds this turn (intent-only / empty replies), for the trajectory's repair count. */
  repairRoundsUsed(): number {
    return this.intentRepairs;
  }

  /** RouteLive: the router asked the user a question instead of working: the task waits, it is not completed. */
  needsInformation(question: string): void {
    this.question = question.slice(0, 400);
  }

  /** RouteLive: the turn is paused for the user's approval of a lower-quality continuation. */
  awaitingApproval(note: string): void {
    if (this.ended) return;
    try {
      this.store.awaitApproval(this.taskId, note.slice(0, 400));
      try {
        this.onApproval?.({ taskId: this.taskId, note: note.slice(0, 400) });
      } catch { /* the stream notice never stops the task record */ }
    } catch { /* bookkeeping only */ }
  }

  /** What the router did during the turn: the model it used, and every attempt that did not answer as a recorded fallback. */
  noteDecisions(decisions: readonly Decision[]): void {
    if (this.ended) return;
    try {
      for (const d of decisions) {
        const answered = d.tried.find((t) => t.result === "answered");
        this.store.addEvent(this.taskId, "routed:" + this.attemptId + ":" + d.at, "routed", this.attemptId, {
          picked: d.picked, mode: d.mode ?? null, model: d.model ?? null, effort: d.effort ?? null, title: d.title ?? null, level: d.rating.level, via: answered?.transport ?? null,
        });
        d.tried.forEach((t, i) => {
          if (t.result === "answered" || this.hooked.has(t.key)) return;
          const next = d.tried[i + 1];
          const sameApp = next !== undefined && next.key.split("/")[0] === t.key.split("/")[0];
          this.store.recordFallback(this.taskId, { fromAttempt: this.attemptId, tier: next === undefined ? "none-left" : sameApp ? "same-app-other-model" : "other-app", from: t.key, to: next?.key ?? null, reason: t.result + ": " + t.detail.slice(0, 160), continuityHash: null });
        });
      }
    } catch { /* bookkeeping only */ }
  }

  /** Ends the attempt, then settles the task from the turn's real outcome. Idempotent. */
  finish(outcome: { stopReason: string; error?: string | undefined; cancelled: boolean; verification: VerifyResult | null; changedFiles: boolean }): void {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== null) clearInterval(this.timer);
    try {
      if (outcome.cancelled) {
        this.store.endAttempt(this.taskId, this.attemptId, { state: "STOPPED" });
        return;
      }
      if (outcome.stopReason === "error") {
        this.store.endAttempt(this.taskId, this.attemptId, { state: "FAILED", failure: { scope: "application", reason: (outcome.error ?? "the turn failed").slice(0, 200) } });
        return;
      }
      if (this.question !== null) {
        const note = "needs information: " + this.question;
        this.store.suspend(this.taskId, note.slice(0, 400));
        this.store.endAttempt(this.taskId, this.attemptId, { state: "STOPPED", failure: { scope: "task", reason: note.slice(0, 200) } });
        return;
      }
      this.store.endAttempt(this.taskId, this.attemptId, { state: "COMPLETED" });
      const v = outcome.verification;
      if (!outcome.changedFiles || v === null) this.store.verify(this.taskId, { status: "not-applicable", command: null, detail: "no files changed, nothing to verify" });
      else if (v.status === "pass") this.store.verify(this.taskId, { status: "pass", command: v.command, detail: "verification passed" });
      else if (v.status === "fail") {
        this.store.verify(this.taskId, { status: "fail", command: v.command, detail: v.tail.slice(-200) || "verification failed" });
        // What is left to do is what the check said is wrong: a resumed or taking-over executor starts from it.
        this.store.addRemaining(this.taskId, ("Fix the failing verification (" + (v.command ?? "check") + "): " + (v.tail.slice(-400) || "verification failed")).slice(0, 600));
      }
      else this.store.verify(this.taskId, { status: "unverified", command: v.command, detail: v.reason ?? "not verified" });
    } catch { /* bookkeeping only */ }
  }

  record(): TaskRecord | undefined {
    return this.store.get(this.taskId);
  }
}
