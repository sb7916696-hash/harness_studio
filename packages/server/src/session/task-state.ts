/**
 * Task state and audit (Phase 9 F): a persistent record per routed task, one workspace lease so two agents
 * never write the same folder, idempotent attempt start/recovery, and event de-duplication.
 *
 * Invariants (tested):
 *  - RUNNING exists only while an attempt is registered live in THIS process. A record loaded from disk that
 *    says RUNNING is turned into INTERRUPTED (recoverable): nothing is shown as running with no live execution.
 *  - COMPLETED is reachable only through VERIFYING with a final verification of `pass` or `not-applicable`.
 *    A change that could not be verified ends in NEEDS_REVIEW, a failing verification in FAILED.
 *  - One lease per workspace. A second executor is refused while the lease is live; an expired lease may be
 *    taken over, which raises the fencing token so a stale holder's later writes are refused.
 *  - Starting an attempt with an idempotency key already seen returns the existing attempt (no duplicate run).
 *  - An event with an id already recorded is ignored.
 *
 * Time is injected. Writes are atomic (temp file + rename); a torn or foreign file is ignored.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { globalRedactor } from "../vault/redactor.js";

export type TaskStatus = "PLANNED" | "RUNNING" | "CHECKPOINTED" | "SUSPENDED" | "AWAITING_APPROVAL" | "INTERRUPTED" | "VERIFYING" | "NEEDS_REVIEW" | "COMPLETED" | "FAILED" | "CANCELLED";

export const TERMINAL: readonly TaskStatus[] = ["COMPLETED", "FAILED", "CANCELLED", "NEEDS_REVIEW"];

const ALLOWED: Record<TaskStatus, TaskStatus[]> = {
  PLANNED: ["RUNNING", "SUSPENDED", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  RUNNING: ["CHECKPOINTED", "SUSPENDED", "INTERRUPTED", "VERIFYING", "FAILED", "CANCELLED"],
  CHECKPOINTED: ["RUNNING", "SUSPENDED", "INTERRUPTED", "FAILED", "CANCELLED"],
  SUSPENDED: ["RUNNING", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  AWAITING_APPROVAL: ["RUNNING", "SUSPENDED", "FAILED", "CANCELLED"],
  INTERRUPTED: ["RUNNING", "SUSPENDED", "FAILED", "CANCELLED"],
  VERIFYING: ["COMPLETED", "NEEDS_REVIEW", "RUNNING", "FAILED", "INTERRUPTED", "CANCELLED"],
  NEEDS_REVIEW: ["RUNNING", "COMPLETED", "FAILED", "CANCELLED"],
  COMPLETED: [],
  FAILED: ["RUNNING"],
  CANCELLED: [],
};

export interface QuotaSnapshotRecord {
  scope: string;
  subject: string;
  evidence: string;
  remainingRequests: number | null;
  remainingTokens: number | null;
  resetAt: number | null;
  exhausted: boolean;
  observedAt: number;
}

export type AttemptState = "STARTING" | "RUNNING" | "COMPLETED" | "EXHAUSTED" | "FAILED" | "INTERRUPTED" | "STOPPED";

export interface AttemptRecord {
  attemptId: string;
  /** Caller-chosen key: starting the same key twice yields this attempt, not a second one. */
  idempotencyKey: string;
  executionId: string;
  app: string;
  provider: string;
  model: string | null;
  effort: string | null;
  sessionId: string | null;
  connectionMethod: string;
  quota: QuotaSnapshotRecord[];
  promptVersion: string;
  promptHash: string;
  state: AttemptState;
  startedAt: number;
  endedAt: number | null;
  failure: { scope: string; reason: string; state?: string } | null;
  /** Fencing token of the workspace lease this attempt ran under. */
  leaseFence: number;
}

export interface TaskEvent {
  /** Unique per logical event; a repeat is ignored. */
  id: string;
  at: number;
  type: string;
  attemptId: string | null;
  detail: Record<string, unknown>;
}

export interface FallbackRecord {
  at: number;
  fromAttempt: string;
  tier: string;
  from: string;
  to: string | null;
  reason: string;
  continuityHash: string | null;
}

export type VerificationStatus = "pass" | "fail" | "unverified" | "not-applicable";

export interface TaskRecord {
  schema: 1;
  taskId: string;
  workspace: string;
  request: string;
  objective: string;
  complexity: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  attempts: AttemptRecord[];
  events: TaskEvent[];
  completed: string[];
  remaining: string[];
  fileChanges: Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>;
  tests: Array<{ command: string; result: "passed" | "failed"; at: number }>;
  fallbacks: FallbackRecord[];
  finalVerification: { status: VerificationStatus; command: string | null; detail: string; at: number } | null;
  /** Why the task is not running (suspended, awaiting approval, interrupted...). */
  note: string | null;
  /** The user approved a lower-quality continuation of THIS task (TaskStore.approve): recorded, never assumed. */
  approvedDowngrade?: { at: number; note: string | null };
}

export interface Lease {
  workspace: string;
  executionId: string;
  taskId: string;
  fence: number;
  acquiredAt: number;
  expiresAt: number;
}

export class TaskStateError extends Error {
  constructor(public readonly code: "lease-held" | "bad-transition" | "unknown-task" | "not-holder" | "not-verified" | "no-live-execution", message: string) {
    super(message);
  }
}

export interface TaskStoreOptions {
  file?: string | null;
  now?: () => number;
  /** Lease time to live; a holder renews with `heartbeat`. */
  leaseTtlMs?: number;
}

const MAX_EVENTS = 500;
const id = (prefix: string): string => prefix + "_" + crypto.randomBytes(6).toString("hex");

interface Persisted {
  version: 1;
  tasks: TaskRecord[];
  leases: Lease[];
  fence: number;
}

export class TaskStore {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly leases = new Map<string, Lease>();
  /** Executions registered live in this process (never persisted). */
  private readonly live = new Set<string>();
  private fenceCounter = 0;
  private readonly file: string | null;
  private readonly nowFn: () => number;
  private readonly ttl: number;
  /** Tasks whose RUNNING state was found on disk with no live execution: reported after load. */
  readonly recoveredInterrupted: string[] = [];

  constructor(opts: TaskStoreOptions = {}) {
    this.file = opts.file ?? null;
    this.nowFn = opts.now ?? Date.now;
    this.ttl = opts.leaseTtlMs ?? 120_000;
    this.load();
  }

  private now(): number {
    return this.nowFn();
  }

  // ---- persistence ----

  private load(): void {
    if (this.file === null) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Persisted> | null;
      if (raw === null || raw.version !== 1 || !Array.isArray(raw.tasks)) return;
      for (const t of raw.tasks) if (typeof t?.taskId === "string" && t.schema === 1 && Array.isArray(t.attempts) && Array.isArray(t.events)) this.tasks.set(t.taskId, t);
      for (const l of Array.isArray(raw.leases) ? raw.leases : []) if (typeof l?.workspace === "string" && typeof l.executionId === "string") this.leases.set(l.workspace, l);
      this.fenceCounter = typeof raw.fence === "number" ? raw.fence : 0;
    } catch { /* no file or a torn one: start empty */ }
    // Nothing is live after a restart: a persisted RUNNING/STARTING is INTERRUPTED, its lease is kept until it expires.
    for (const t of this.tasks.values()) {
      let changed = false;
      for (const a of t.attempts) if (a.state === "RUNNING" || a.state === "STARTING") {
        a.state = "INTERRUPTED";
        a.endedAt = this.now();
        a.failure = { scope: "application", reason: "the process ended while the attempt was running" };
        changed = true;
      }
      if (t.status === "RUNNING" || t.status === "VERIFYING") {
        t.status = "INTERRUPTED";
        t.note = "the process ended while the task was " + (changed ? "running" : "running or verifying") + "; it can be recovered";
        t.updatedAt = this.now();
        this.addEventInner(t, "recovered-interrupted:" + t.taskId + ":" + t.updatedAt, "interrupted", null, { reason: t.note });
        this.recoveredInterrupted.push(t.taskId);
      }
    }
    if (this.recoveredInterrupted.length > 0) this.save();
  }

  private save(): void {
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const data: Persisted = { version: 1, tasks: [...this.tasks.values()], leases: [...this.leases.values()], fence: this.fenceCounter };
      const tmp = this.file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(globalRedactor.redactObject(data, 0, true))); // secrets never reach the state file; its own hashes are kept
      fs.renameSync(tmp, this.file);
    } catch { /* a state file that can't be written never stops the task; the in-memory record stays */ }
  }

  // ---- tasks ----

  createTask(input: { taskId?: string; workspace: string; request: string; objective: string; complexity: string; remaining?: string[] }): TaskRecord {
    const taskId = input.taskId ?? id("task");
    const existing = this.tasks.get(taskId);
    if (existing !== undefined) return existing;
    const t = this.now();
    const rec: TaskRecord = { schema: 1, taskId, workspace: path.resolve(input.workspace), request: input.request, objective: input.objective, complexity: input.complexity, status: "PLANNED", createdAt: t, updatedAt: t, attempts: [], events: [], completed: [], remaining: input.remaining ?? [], fileChanges: [], tests: [], fallbacks: [], finalVerification: null, note: null };
    this.tasks.set(taskId, rec);
    this.addEventInner(rec, "created:" + taskId, "created", null, {});
    this.save();
    return rec;
  }

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  private must(taskId: string): TaskRecord {
    const t = this.tasks.get(taskId);
    if (t === undefined) throw new TaskStateError("unknown-task", "no task " + taskId);
    return t;
  }

  list(): TaskRecord[] {
    return [...this.tasks.values()];
  }

  /** The status to SHOW: RUNNING only with a live execution. Anything else that claims to run is shown as INTERRUPTED. */
  displayStatus(taskId: string): TaskStatus {
    const t = this.must(taskId);
    if (t.status === "RUNNING" && !t.attempts.some((a) => (a.state === "RUNNING" || a.state === "STARTING") && this.live.has(a.executionId))) return "INTERRUPTED";
    return t.status;
  }

  private transition(t: TaskRecord, to: TaskStatus, note: string | null = null): void {
    if (t.status === to) return;
    if (!ALLOWED[t.status].includes(to)) throw new TaskStateError("bad-transition", "task " + t.taskId + ": " + t.status + " -> " + to + " is not allowed");
    if (to === "COMPLETED" && !(t.finalVerification !== null && (t.finalVerification.status === "pass" || t.finalVerification.status === "not-applicable"))) throw new TaskStateError("not-verified", "task " + t.taskId + " cannot be COMPLETED before a passing verification");
    if (to === "RUNNING" && !t.attempts.some((a) => (a.state === "RUNNING" || a.state === "STARTING") && this.live.has(a.executionId))) throw new TaskStateError("no-live-execution", "task " + t.taskId + " cannot be RUNNING without a live execution");
    t.status = to;
    t.note = note;
    t.updatedAt = this.now();
  }

  // ---- events ----

  private addEventInner(t: TaskRecord, eventId: string, type: string, attemptId: string | null, detail: Record<string, unknown>): boolean {
    if (t.events.some((e) => e.id === eventId)) return false;
    t.events.push({ id: eventId, at: this.now(), type, attemptId, detail });
    if (t.events.length > MAX_EVENTS) t.events.splice(0, t.events.length - MAX_EVENTS);
    return true;
  }

  /** Records an event once. Returns false for a repeat (same id). */
  addEvent(taskId: string, eventId: string, type: string, attemptId: string | null, detail: Record<string, unknown> = {}): boolean {
    const t = this.must(taskId);
    const added = this.addEventInner(t, eventId, type, attemptId, detail);
    if (added) {
      t.updatedAt = this.now();
      this.save();
    }
    return added;
  }

  // ---- leases ----

  leaseOf(workspace: string): Lease | undefined {
    const l = this.leases.get(path.resolve(workspace));
    if (l !== undefined && l.expiresAt <= this.now() && !this.live.has(l.executionId)) return undefined;
    return l;
  }

  private acquire(workspace: string, executionId: string, taskId: string): Lease {
    const ws = path.resolve(workspace);
    const cur = this.leases.get(ws);
    if (cur !== undefined && cur.executionId === executionId) return cur;
    if (cur !== undefined && cur.expiresAt > this.now() && this.live.has(cur.executionId)) throw new TaskStateError("lease-held", "workspace " + ws + " is being written by execution " + cur.executionId + " (task " + cur.taskId + ")");
    if (cur !== undefined && cur.expiresAt > this.now() && !this.live.has(cur.executionId)) {
      // Held by an execution that is not live in this process (a restart): it has no writer, so it may be taken over.
    }
    const lease: Lease = { workspace: ws, executionId, taskId, fence: ++this.fenceCounter, acquiredAt: this.now(), expiresAt: this.now() + this.ttl };
    this.leases.set(ws, lease);
    return lease;
  }

  /** A holder proves it is alive and extends its lease. A stale holder (taken over) is refused. */
  heartbeat(workspace: string, executionId: string, fence: number): void {
    const l = this.leases.get(path.resolve(workspace));
    if (l === undefined || l.executionId !== executionId || l.fence !== fence) throw new TaskStateError("not-holder", "execution " + executionId + " no longer holds the workspace lease");
    l.expiresAt = this.now() + this.ttl;
    this.save();
  }

  /** A write guard: true only for the current holder with the current fence. */
  mayWrite(workspace: string, executionId: string, fence: number): boolean {
    const l = this.leases.get(path.resolve(workspace));
    return l !== undefined && l.executionId === executionId && l.fence === fence && this.live.has(executionId);
  }

  private releaseLease(workspace: string, executionId: string): void {
    const ws = path.resolve(workspace);
    if (this.leases.get(ws)?.executionId === executionId) this.leases.delete(ws);
  }

  // ---- attempts ----

  /**
   * Starts an attempt: takes the workspace lease, registers the execution live, moves the task to RUNNING.
   * The same `idempotencyKey` again returns the attempt that already exists (`duplicate: true`) and changes nothing.
   */
  beginAttempt(taskId: string, input: { idempotencyKey: string; app: string; provider: string; model: string | null; effort?: string | null; sessionId?: string | null; connectionMethod: string; quota?: QuotaSnapshotRecord[]; promptVersion: string; promptHash: string }): { attempt: AttemptRecord; duplicate: boolean } {
    const t = this.must(taskId);
    const dup = t.attempts.find((a) => a.idempotencyKey === input.idempotencyKey);
    if (dup !== undefined) return { attempt: dup, duplicate: true };
    if (t.status === "COMPLETED" || t.status === "CANCELLED") throw new TaskStateError("bad-transition", "task " + taskId + " is " + t.status);
    // Never two executions of one task at once.
    const running = t.attempts.find((a) => (a.state === "RUNNING" || a.state === "STARTING") && this.live.has(a.executionId));
    if (running !== undefined) throw new TaskStateError("lease-held", "task " + taskId + " already has a live attempt " + running.attemptId);
    const executionId = id("exec");
    const lease = this.acquire(t.workspace, executionId, taskId);
    this.live.add(executionId);
    const attempt: AttemptRecord = { attemptId: id("att"), idempotencyKey: input.idempotencyKey, executionId, app: input.app, provider: input.provider, model: input.model, effort: input.effort ?? null, sessionId: input.sessionId ?? null, connectionMethod: input.connectionMethod, quota: input.quota ?? [], promptVersion: input.promptVersion, promptHash: input.promptHash, state: "RUNNING", startedAt: this.now(), endedAt: null, failure: null, leaseFence: lease.fence };
    t.attempts.push(attempt);
    try {
      this.transition(t, "RUNNING");
    } catch (e) {
      // Roll back: the attempt did not start.
      t.attempts.pop();
      this.live.delete(executionId);
      this.releaseLease(t.workspace, executionId);
      throw e;
    }
    this.addEventInner(t, "attempt-start:" + attempt.attemptId, "attempt-started", attempt.attemptId, { app: input.app, model: input.model, promptHash: input.promptHash });
    this.save();
    return { attempt, duplicate: false };
  }

  /** The caller's work product so far. Merged by path / command so a repeated checkpoint adds nothing twice. */
  checkpoint(taskId: string, attemptId: string, progress: { completed?: string[]; remaining?: string[]; fileChanges?: TaskRecord["fileChanges"]; tests?: Array<{ command: string; result: "passed" | "failed" }>; sessionId?: string | null }): void {
    const t = this.must(taskId);
    const a = this.attemptOf(t, attemptId);
    if (!this.live.has(a.executionId)) throw new TaskStateError("no-live-execution", "attempt " + attemptId + " is not live");
    for (const c of progress.completed ?? []) if (!t.completed.includes(c)) t.completed.push(c);
    if (progress.remaining !== undefined) t.remaining = progress.remaining.filter((r) => !t.completed.includes(r));
    for (const f of progress.fileChanges ?? []) {
      const i = t.fileChanges.findIndex((x) => x.path === f.path);
      if (i >= 0) t.fileChanges[i] = f;
      else t.fileChanges.push(f);
    }
    for (const x of progress.tests ?? []) {
      if (!t.tests.some((y) => y.command === x.command && y.result === x.result)) t.tests.push({ ...x, at: this.now() });
    }
    if (progress.sessionId !== undefined) a.sessionId = progress.sessionId;
    this.addEventInner(t, "checkpoint:" + attemptId + ":" + t.completed.length + ":" + t.fileChanges.length + ":" + t.tests.length, "checkpoint", attemptId, { completed: t.completed.length, remaining: t.remaining.length });
    // A checkpoint keeps the task running; the status stays RUNNING while the execution is live.
    this.heartbeat(t.workspace, a.executionId, a.leaseFence);
  }

  private attemptOf(t: TaskRecord, attemptId: string): AttemptRecord {
    const a = t.attempts.find((x) => x.attemptId === attemptId);
    if (a === undefined) throw new TaskStateError("unknown-task", "no attempt " + attemptId);
    return a;
  }

  /**
   * Fills in what is only known once the router has picked (app, model, effort) and what was really sent (prompt version and hash).
   * Only a live attempt can be annotated; the change is logged as an event so the audit trail shows it.
   */
  annotateAttempt(taskId: string, attemptId: string, patch: Partial<Pick<AttemptRecord, "app" | "provider" | "model" | "effort" | "connectionMethod" | "promptVersion" | "promptHash" | "quota" | "sessionId">>): void {
    const t = this.must(taskId);
    const a = this.attemptOf(t, attemptId);
    if (!this.live.has(a.executionId)) throw new TaskStateError("no-live-execution", "attempt " + attemptId + " is not live");
    Object.assign(a, patch);
    this.addEventInner(t, "attempt-annotated:" + attemptId + ":" + (patch.promptHash ?? "").slice(0, 12), "attempt-annotated", attemptId, { app: a.app, model: a.model, promptVersion: a.promptVersion, promptHash: a.promptHash });
    this.save();
  }

  /** Ends an attempt that ran out (quota, window, session, provider): the task is suspended with its saved state. */
  endAttempt(taskId: string, attemptId: string, outcome: { state: "EXHAUSTED" | "FAILED" | "STOPPED" | "COMPLETED"; failure?: { scope: string; reason: string; state?: string } }): void {
    const t = this.must(taskId);
    const a = this.attemptOf(t, attemptId);
    if (a.state !== "RUNNING" && a.state !== "STARTING") return; // idempotent: a second end changes nothing
    a.state = outcome.state;
    a.endedAt = this.now();
    a.failure = outcome.failure ?? null;
    this.live.delete(a.executionId);
    this.releaseLease(t.workspace, a.executionId);
    this.addEventInner(t, "attempt-end:" + attemptId, "attempt-ended", attemptId, { state: outcome.state, ...(outcome.failure ?? {}) });
    if (t.status === "RUNNING" || t.status === "CHECKPOINTED") {
      if (outcome.state === "COMPLETED") this.transition(t, "VERIFYING");
      else if (outcome.state === "STOPPED") this.transition(t, "CANCELLED");
      else this.transition(t, "SUSPENDED", outcome.failure?.reason ?? outcome.state);
    }
    this.save();
  }

  recordFallback(taskId: string, f: Omit<FallbackRecord, "at">): void {
    const t = this.must(taskId);
    if (!t.fallbacks.some((x) => x.fromAttempt === f.fromAttempt && x.tier === f.tier && x.to === f.to)) t.fallbacks.push({ ...f, at: this.now() });
    this.addEventInner(t, "fallback:" + f.fromAttempt + ":" + f.tier + ":" + (f.to ?? "none"), "fallback", f.fromAttempt, { tier: f.tier, to: f.to, reason: f.reason });
    this.save();
  }

  /** Adds a piece of remaining work (for example the harness's verification failure text). Merged: the same text is never added twice. */
  addRemaining(taskId: string, item: string): void {
    const t = this.must(taskId);
    const text = item.trim();
    if (text === "" || t.remaining.includes(text)) return;
    t.remaining.push(text);
    t.updatedAt = this.now();
    this.save();
  }

  /** Waiting for the user (a significant quality trade-off). */
  awaitApproval(taskId: string, note: string): void {
    const t = this.must(taskId);
    // A new wait needs a new approval: an earlier one covered an earlier drop.
    delete t.approvedDowngrade;
    this.transition(t, "AWAITING_APPROVAL", note);
    this.addEventInner(t, "approval-wait:" + t.attempts.length + ":" + note.slice(0, 40), "awaiting-approval", null, { note });
    this.save();
  }

  /**
   * The user's approval of the pending lower-quality continuation. Only valid while AWAITING_APPROVAL; idempotent once given.
   * It records the approval (field + event) and changes nothing else: the caller resumes the task, which starts a new attempt.
   */
  approve(taskId: string): { alreadyApproved: boolean } {
    const t = this.must(taskId);
    if (t.approvedDowngrade !== undefined && t.status !== "AWAITING_APPROVAL") return { alreadyApproved: true };
    if (t.status !== "AWAITING_APPROVAL") throw new TaskStateError("bad-transition", "task " + taskId + " is " + t.status + ", nothing is waiting for approval");
    const already = t.approvedDowngrade !== undefined;
    if (!already) {
      t.approvedDowngrade = { at: this.now(), note: t.note };
      this.addEventInner(t, "approved:" + t.attempts.length, "approved", null, { note: t.note });
      t.updatedAt = this.now();
      this.save();
    }
    return { alreadyApproved: already };
  }

  suspend(taskId: string, note: string): void {
    const t = this.must(taskId);
    if (t.status !== "SUSPENDED") this.transition(t, "SUSPENDED", note);
    this.save();
  }

  /** The final verification. `pass`/`not-applicable` completes the task; `unverified` needs review; `fail` fails it. */
  verify(taskId: string, v: { status: VerificationStatus; command: string | null; detail: string }): TaskStatus {
    const t = this.must(taskId);
    if (t.status !== "VERIFYING" && t.status !== "NEEDS_REVIEW") throw new TaskStateError("bad-transition", "task " + taskId + " is " + t.status + ", not being verified");
    t.finalVerification = { ...v, at: this.now() };
    this.addEventInner(t, "verify:" + t.attempts.length + ":" + v.status, "verification", null, { status: v.status, command: v.command });
    if (v.status === "pass" || v.status === "not-applicable") this.transition(t, "COMPLETED");
    else if (v.status === "unverified") this.transition(t, "NEEDS_REVIEW", "a change was made and nothing could verify it");
    else this.transition(t, "FAILED", "verification failed: " + v.detail.slice(0, 200));
    this.save();
    return t.status;
  }

  cancel(taskId: string): void {
    const t = this.must(taskId);
    for (const a of t.attempts) if (a.state === "RUNNING" || a.state === "STARTING") {
      a.state = "STOPPED";
      a.endedAt = this.now();
      this.live.delete(a.executionId);
      this.releaseLease(t.workspace, a.executionId);
    }
    if (!TERMINAL.includes(t.status) || t.status === "NEEDS_REVIEW") this.transition(t, "CANCELLED");
    this.save();
  }

  /**
   * Idempotent recovery of a suspended/interrupted task: returns what the next executor must do (only `remaining`)
   * and whether recovery is allowed now. It never starts anything: the caller begins an attempt (which takes the lease).
   */
  recoverable(taskId: string): { ok: boolean; reason: string; remaining: string[]; completed: string[]; code: "ok" | "live" | "status" | "lease" } {
    const t = this.must(taskId);
    const live = t.attempts.some((a) => (a.state === "RUNNING" || a.state === "STARTING") && this.live.has(a.executionId));
    if (live) return { ok: false, code: "live", reason: "an attempt is still live: nothing to recover", remaining: t.remaining, completed: t.completed };
    if (!(["SUSPENDED", "INTERRUPTED", "AWAITING_APPROVAL", "CHECKPOINTED", "NEEDS_REVIEW", "FAILED"] as TaskStatus[]).includes(t.status)) return { ok: false, code: "status", reason: "task is " + t.status, remaining: t.remaining, completed: t.completed };
    const lease = this.leaseOf(t.workspace);
    if (lease !== undefined && this.live.has(lease.executionId)) return { ok: false, code: "lease", reason: "another execution holds the workspace", remaining: t.remaining, completed: t.completed };
    return { ok: true, code: "ok", reason: "no live execution: it can continue with the remaining work only", remaining: t.remaining, completed: t.completed };
  }

  /** Test and shutdown helper: forget live registrations (as a process exit does). */
  dropLive(): void {
    this.live.clear();
  }

  isLive(executionId: string): boolean {
    return this.live.has(executionId);
  }
}
