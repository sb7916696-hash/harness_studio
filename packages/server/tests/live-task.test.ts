/**
 * The live session path records every routed turn as a persistent task (session/live-task.ts + session/task-state.ts):
 * one task, one attempt, the app the router really used, a final verification, and never two routed turns on one workspace.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startFlow, type Flow, type FlowOptions } from "./fixtures/flow-kit.js";
import { LiveTask } from "../src/session/live-task.js";
import { TaskStore } from "../src/session/task-state.js";

const PROMPT = "create a file named hello.txt containing the word hello";
const flows: Flow[] = [];
afterEach(async () => {
  for (const f of flows.splice(0)) {
    await f.stop().catch(() => undefined);
    f.cleanup();
  }
});
const AGENTS: FlowOptions["agents"] = [
  { id: "codex", model: "a-1", tier: "balanced", mode: "write" as never },
  { id: "gemini-cli", model: "b-1", tier: "fast", mode: "write" as never },
];

describe("a routed turn is a persistent task", () => {
  it("creates one task with one attempt, records the router's pick, and settles after verification (never RUNNING afterwards)", async () => {
    const f = await startFlow({ brain: "down", agents: AGENTS });
    flows.push(f);
    const id = await f.newSession();
    await f.turn(id, PROMPT);
    expect(fs.readFileSync(path.join(f.workspace, "hello.txt"), "utf8")).toBe("hello\n");

    const list = (await f.get<{ tasks: Array<{ taskId: string; status: string; attempts: number; verification: string | null }> }>("/api/tasks")).body.tasks;
    expect(list).toHaveLength(1);
    expect(list[0]!.attempts).toBe(1);
    expect(["COMPLETED", "NEEDS_REVIEW"]).toContain(list[0]!.status); // verified, or honestly "nothing could verify it"
    expect(list[0]!.status).not.toBe("RUNNING");
    const task = (await f.get<{ task: { request: string; complexity: string; events: Array<{ type: string; detail: Record<string, unknown> }>; attempts: Array<{ state: string; connectionMethod: string }> } }>("/api/tasks/" + list[0]!.taskId)).body.task;
    expect(task.request).toBe(PROMPT);
    expect(task.attempts[0]!.state).toBe("COMPLETED");
    const routed = task.events.find((e) => e.type === "routed");
    expect(String(routed?.detail.picked)).toMatch(/^(codex|gemini-cli)\//);
    expect(task.events.some((e) => e.type === "analysis")).toBe(true);
    // The lease is released: the workspace is free for the next turn.
    expect(f.ctx.tasks.leaseOf(f.workspace)).toBeUndefined();
  }, 60_000);

  it("a second turn is a second task; the workspace lease is free in between", async () => {
    const f = await startFlow({ brain: "down", agents: AGENTS });
    flows.push(f);
    const id = await f.newSession();
    await f.turn(id, PROMPT);
    await f.turn(id, "create a file named hello2.txt containing the word hello");
    const list = (await f.get<{ tasks: unknown[] }>("/api/tasks")).body.tasks;
    expect(list).toHaveLength(2);
  }, 90_000);
});

describe("LiveTask", () => {
  it("refuses a second execution on a workspace that is being written, then allows it once the first ends", () => {
    const store = new TaskStore();
    const ws = path.resolve("C:/tmp/ws-live-task");
    const a = LiveTask.begin(store, { workspace: ws, request: "build a thing", sessionId: "ses_aaaaaaaa", turnId: "turn_0000000001" });
    expect(a.ok).toBe(true);
    const b = LiveTask.begin(store, { workspace: ws, request: "build another thing", sessionId: "ses_bbbbbbbb", turnId: "turn_0000000002" });
    expect(b.ok).toBe(false);
    if (a.ok) a.task.finish({ stopReason: "stop", cancelled: false, verification: null, changedFiles: false });
    const c = LiveTask.begin(store, { workspace: ws, request: "build another thing", sessionId: "ses_bbbbbbbb", turnId: "turn_0000000003" });
    expect(c.ok).toBe(true);
    if (c.ok) c.task.finish({ stopReason: "error", error: "boom", cancelled: false, verification: null, changedFiles: false });
    const failed = store.list().find((t) => t.request === "build another thing" && t.attempts[0]?.state === "FAILED");
    expect(failed).toBeDefined();
    expect(store.displayStatus(failed!.taskId)).not.toBe("RUNNING");
  });

  it("a cancelled turn ends its attempt STOPPED and the task CANCELLED; COMPLETED needs verification", () => {
    const store = new TaskStore();
    const r = LiveTask.begin(store, { workspace: path.resolve("C:/tmp/ws-live-task-2"), request: "write tests", sessionId: "ses_cccccccc", turnId: "turn_0000000009" });
    if (!r.ok) throw new Error("should start");
    r.task.finish({ stopReason: "cancelled", cancelled: true, verification: null, changedFiles: false });
    const t = r.task.record()!;
    expect(t.attempts[0]!.state).toBe("STOPPED");
    expect(t.status).toBe("CANCELLED");
    expect(t.finalVerification).toBeNull();
  });
});
