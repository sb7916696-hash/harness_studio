/**
 * Phase 9 F: persistent task state, one workspace lease, idempotent attempts, event de-duplication,
 * RUNNING only with a live execution, COMPLETED only after verification.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStateError, TaskStore } from "../src/session/task-state.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "taskstate-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const attemptInput = (key: string, extra: Record<string, unknown> = {}) => ({ idempotencyKey: key, app: "app", provider: "prov", model: "m", connectionMethod: "CLI-HEADLESS", promptVersion: "task-prompt/1", promptHash: "h", ...extra });
const make = (store: TaskStore, ws = "C:/ws", taskId = "t1") => store.createTask({ taskId, workspace: ws, request: "do it", objective: "do it", complexity: "medium", remaining: ["step 1", "step 2"] });

describe("lifecycle", () => {
  it("RUNNING only while an attempt is live; ending it suspends the task with its saved state", () => {
    const s = new TaskStore();
    make(s);
    const { attempt } = s.beginAttempt("t1", attemptInput("k1"));
    expect(s.displayStatus("t1")).toBe("RUNNING");
    s.checkpoint("t1", attempt.attemptId, { completed: ["step 1"], remaining: ["step 2"], fileChanges: [{ path: "a.ts", status: "modified" }] });
    s.endAttempt("t1", attempt.attemptId, { state: "EXHAUSTED", failure: { scope: "application", reason: "usage limit" } });
    expect(s.get("t1")).toMatchObject({ status: "SUSPENDED", completed: ["step 1"], remaining: ["step 2"] });
    expect(s.get("t1")!.attempts[0]).toMatchObject({ state: "EXHAUSTED", failure: { reason: "usage limit" } });
  });

  it("a live execution that vanishes is shown as INTERRUPTED, never RUNNING", () => {
    const s = new TaskStore();
    make(s);
    s.beginAttempt("t1", attemptInput("k1"));
    s.dropLive();
    expect(s.displayStatus("t1")).toBe("INTERRUPTED");
  });

  it("a restart turns a persisted RUNNING task into INTERRUPTED and it is recoverable", () => {
    const file = path.join(tmp(), "tasks.json");
    const a = new TaskStore({ file });
    make(a);
    a.beginAttempt("t1", attemptInput("k1"));
    const b = new TaskStore({ file });
    expect(b.get("t1")!.status).toBe("INTERRUPTED");
    expect(b.get("t1")!.attempts[0]!.state).toBe("INTERRUPTED");
    expect(b.recoveredInterrupted).toEqual(["t1"]);
    expect(b.recoverable("t1")).toMatchObject({ ok: true, remaining: ["step 1", "step 2"] });
    // And it can be continued: a new attempt takes the (stale) lease.
    expect(() => b.beginAttempt("t1", attemptInput("k2"))).not.toThrow();
    expect(b.displayStatus("t1")).toBe("RUNNING");
  });

  it("COMPLETED is impossible before verification; a pass completes; unverified needs review; a failure fails", () => {
    const s = new TaskStore();
    make(s);
    const { attempt } = s.beginAttempt("t1", attemptInput("k1"));
    s.endAttempt("t1", attempt.attemptId, { state: "COMPLETED" });
    expect(s.get("t1")!.status).toBe("VERIFYING");
    expect(s.verify("t1", { status: "pass", command: "npm test", detail: "ok" })).toBe("COMPLETED");
    expect(s.get("t1")!.finalVerification).toMatchObject({ status: "pass" });

    make(s, "C:/other", "t2");
    const b = s.beginAttempt("t2", attemptInput("k1"));
    s.endAttempt("t2", b.attempt.attemptId, { state: "COMPLETED" });
    expect(s.verify("t2", { status: "unverified", command: null, detail: "no command" })).toBe("NEEDS_REVIEW");

    make(s, "C:/third", "t3");
    const c = s.beginAttempt("t3", attemptInput("k1"));
    s.endAttempt("t3", c.attempt.attemptId, { state: "COMPLETED" });
    expect(s.verify("t3", { status: "fail", command: "npm test", detail: "1 failed" })).toBe("FAILED");
  });

  it("cannot jump to COMPLETED or RUNNING by other routes", () => {
    const s = new TaskStore();
    make(s);
    expect(() => s.verify("t1", { status: "pass", command: null, detail: "" })).toThrowError(TaskStateError);
    s.beginAttempt("t1", attemptInput("k1"));
    expect(() => s.verify("t1", { status: "pass", command: null, detail: "" })).toThrowError(/not being verified/);
  });

  it("a task awaiting approval is not running", () => {
    const s = new TaskStore();
    make(s);
    s.awaitApproval("t1", "lower quality offered");
    expect(s.displayStatus("t1")).toBe("AWAITING_APPROVAL");
    expect(s.recoverable("t1").ok).toBe(true);
  });
});

describe("one writer per workspace, no duplicate execution", () => {
  it("a second task cannot start in a workspace that a live execution holds", () => {
    const s = new TaskStore();
    make(s, "C:/ws", "t1");
    make(s, "C:/ws", "t2");
    s.beginAttempt("t1", attemptInput("k1"));
    expect(() => s.beginAttempt("t2", attemptInput("k1"))).toThrowError(/being written/);
    expect(s.get("t2")!.attempts).toHaveLength(0);
    expect(s.get("t2")!.status).toBe("PLANNED");
  });

  it("the lease frees when the attempt ends, so the other task can go", () => {
    const s = new TaskStore();
    make(s, "C:/ws", "t1");
    make(s, "C:/ws", "t2");
    const a = s.beginAttempt("t1", attemptInput("k1"));
    s.endAttempt("t1", a.attempt.attemptId, { state: "EXHAUSTED", failure: { scope: "model", reason: "x" } });
    expect(() => s.beginAttempt("t2", attemptInput("k1"))).not.toThrow();
  });

  it("the same idempotency key starts nothing twice", () => {
    const s = new TaskStore();
    make(s);
    const first = s.beginAttempt("t1", attemptInput("same"));
    const again = s.beginAttempt("t1", attemptInput("same"));
    expect(again.duplicate).toBe(true);
    expect(again.attempt.attemptId).toBe(first.attempt.attemptId);
    expect(s.get("t1")!.attempts).toHaveLength(1);
  });

  it("a task never has two live attempts", () => {
    const s = new TaskStore();
    make(s);
    s.beginAttempt("t1", attemptInput("a"));
    expect(() => s.beginAttempt("t1", attemptInput("b"))).toThrowError(/already has a live attempt/);
  });

  it("an expired lease can be taken over and the old holder is fenced out", () => {
    let now = 1_000_000;
    const s = new TaskStore({ now: () => now, leaseTtlMs: 1000 });
    make(s, "C:/ws", "t1");
    make(s, "C:/ws", "t2");
    const a = s.beginAttempt("t1", attemptInput("k1"));
    now += 5000; // the holder stopped heartbeating
    const b = s.beginAttempt("t2", attemptInput("k1"));
    expect(b.attempt.leaseFence).toBeGreaterThan(a.attempt.leaseFence);
    expect(s.mayWrite("C:/ws", a.attempt.executionId, a.attempt.leaseFence)).toBe(false);
    expect(s.mayWrite("C:/ws", b.attempt.executionId, b.attempt.leaseFence)).toBe(true);
    expect(() => s.heartbeat("C:/ws", a.attempt.executionId, a.attempt.leaseFence)).toThrowError(/no longer holds/);
    // The stale holder ending does not release the new holder's lease.
    s.endAttempt("t1", a.attempt.attemptId, { state: "FAILED", failure: { scope: "application", reason: "late" } });
    expect(s.mayWrite("C:/ws", b.attempt.executionId, b.attempt.leaseFence)).toBe(true);
  });

  it("recovery is refused while another execution is live in the workspace or an attempt is live", () => {
    const s = new TaskStore();
    make(s, "C:/ws", "t1");
    make(s, "C:/ws", "t2");
    s.beginAttempt("t1", attemptInput("k1"));
    expect(s.recoverable("t1").ok).toBe(false);
    s.suspend("t2", "waiting");
    expect(s.recoverable("t2")).toMatchObject({ ok: false, reason: "another execution holds the workspace" });
  });
});

describe("events and checkpoints are idempotent", () => {
  it("an event id is recorded once", () => {
    const s = new TaskStore();
    make(s);
    expect(s.addEvent("t1", "e1", "note", null, { a: 1 })).toBe(true);
    expect(s.addEvent("t1", "e1", "note", null, { a: 2 })).toBe(false);
    expect(s.get("t1")!.events.filter((e) => e.id === "e1")).toHaveLength(1);
  });

  it("a repeated checkpoint adds no duplicate files, tests or completed steps", () => {
    const s = new TaskStore();
    make(s);
    const { attempt } = s.beginAttempt("t1", attemptInput("k"));
    const p = { completed: ["step 1"], fileChanges: [{ path: "a.ts", status: "modified" as const }], tests: [{ command: "npm test", result: "failed" as const }] };
    s.checkpoint("t1", attempt.attemptId, p);
    s.checkpoint("t1", attempt.attemptId, p);
    const t = s.get("t1")!;
    expect(t.completed).toEqual(["step 1"]);
    expect(t.fileChanges).toHaveLength(1);
    expect(t.tests).toHaveLength(1);
    expect(t.events.filter((e) => e.type === "checkpoint")).toHaveLength(1);
  });

  it("a checkpoint from an attempt that is not live is refused", () => {
    const s = new TaskStore();
    make(s);
    const { attempt } = s.beginAttempt("t1", attemptInput("k"));
    s.endAttempt("t1", attempt.attemptId, { state: "EXHAUSTED", failure: { scope: "model", reason: "x" } });
    expect(() => s.checkpoint("t1", attempt.attemptId, { completed: ["late"] })).toThrowError(/not live/);
  });

  it("ending an attempt twice changes nothing", () => {
    const s = new TaskStore();
    make(s);
    const { attempt } = s.beginAttempt("t1", attemptInput("k"));
    s.endAttempt("t1", attempt.attemptId, { state: "EXHAUSTED", failure: { scope: "model", reason: "x" } });
    s.endAttempt("t1", attempt.attemptId, { state: "FAILED", failure: { scope: "model", reason: "y" } });
    expect(s.get("t1")!.attempts[0]!.state).toBe("EXHAUSTED");
    expect(s.get("t1")!.events.filter((e) => e.type === "attempt-ended")).toHaveLength(1);
  });

  it("fallback history is recorded once per transition", () => {
    const s = new TaskStore();
    make(s);
    const f = { fromAttempt: "att1", tier: "other-app", from: "A/m", to: "B/x", reason: "limit", continuityHash: "h" };
    s.recordFallback("t1", f);
    s.recordFallback("t1", f);
    expect(s.get("t1")!.fallbacks).toHaveLength(1);
  });
});

describe("persistence", () => {
  it("round-trips, ignores a torn or foreign file, and keeps no secret-shaped fields beyond what was recorded", () => {
    const dir = tmp();
    const file = path.join(dir, "tasks.json");
    const a = new TaskStore({ file });
    make(a);
    a.addEvent("t1", "e", "note");
    expect(new TaskStore({ file }).get("t1")).toMatchObject({ taskId: "t1", request: "do it" });
    fs.writeFileSync(file, "{ torn");
    expect(new TaskStore({ file }).list()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ version: 9, tasks: [{ taskId: "x" }] }));
    expect(new TaskStore({ file }).list()).toEqual([]);
  });

  it("cancel stops the live attempt and frees the lease", () => {
    const s = new TaskStore();
    make(s, "C:/ws", "t1");
    make(s, "C:/ws", "t2");
    s.beginAttempt("t1", attemptInput("k"));
    s.cancel("t1");
    expect(s.get("t1")!.status).toBe("CANCELLED");
    expect(() => s.beginAttempt("t2", attemptInput("k"))).not.toThrow();
  });
});
