/**
 * The live session path's use of the persistent task state (session/task-state.ts): every ROUTED turn is one task with one attempt.
 * The router still runs the model call (ModelRouter.run keeps its own in-turn fallback); this records what happened so the task
 * has an id, an attempt, a workspace lease (never two routed turns writing one workspace), the app/model the router really used,
 * its fallback history, and a final verification. RUNNING exists only while the turn is live; COMPLETED only after verification.
 */
import crypto from "node:crypto";
import { analyzeTask } from "../router/task-analysis.js";
import type { Decision } from "../router/router.js";
import type { TaskRecord, TaskStore } from "./task-state.js";
import { TaskStateError } from "./task-state.js";
import type { VerifyResult } from "../router/verify.js";

const HEARTBEAT_MS = 30_000;

export type LiveTaskStart = { ok: true; task: LiveTask } | { ok: false; reason: string };

export class LiveTask {
  private timer: NodeJS.Timeout | null = null;
  private ended = false;

  private constructor(
    private readonly store: TaskStore,
    readonly taskId: string,
    private readonly attemptId: string,
    private readonly workspace: string,
    private readonly executionId: string,
    private readonly fence: number,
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
      task.timer = setInterval(() => {
        try {
          store.heartbeat(task.workspace, task.executionId, task.fence);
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

  private static untracked(): LiveTask {
    const noop = { addEvent: () => true, recordFallback: () => undefined, endAttempt: () => undefined, verify: () => "COMPLETED", heartbeat: () => undefined, cancel: () => undefined, get: () => undefined } as unknown as TaskStore;
    const t = new LiveTask(noop, "untracked", "untracked", "", "", 0);
    t.ended = true;
    return t;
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
          if (t.result === "answered") return;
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
      this.store.endAttempt(this.taskId, this.attemptId, { state: "COMPLETED" });
      const v = outcome.verification;
      if (!outcome.changedFiles || v === null) this.store.verify(this.taskId, { status: "not-applicable", command: null, detail: "no files changed, nothing to verify" });
      else if (v.status === "pass") this.store.verify(this.taskId, { status: "pass", command: v.command, detail: "verification passed" });
      else if (v.status === "fail") this.store.verify(this.taskId, { status: "fail", command: v.command, detail: v.tail.slice(-200) || "verification failed" });
      else this.store.verify(this.taskId, { status: "unverified", command: v.command, detail: v.reason ?? "not verified" });
    } catch { /* bookkeeping only */ }
  }

  record(): TaskRecord | undefined {
    return this.store.get(this.taskId);
  }
}
