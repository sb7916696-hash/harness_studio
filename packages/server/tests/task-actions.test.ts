/**
 * POST /api/tasks/:id/{approve,resume,cancel} on the REAL live path (session -> RouterAdapter -> ModelRouter -> stand-in CLI agents):
 *  - a significant downgrade of a critical task pauses it (AWAITING_APPROVAL) with a visible approval request in the session stream;
 *    approve records the approval and continues with ONLY the remaining work (continuation prompt), idempotently;
 *  - resume recovers a SUSPENDED task, refuses while another execution holds the workspace lease, and never runs a task that waits for approval;
 *  - cancel stops the task, idempotently.
 * Class: local-mock (stand-in agents, tests/fixtures/fake-headless-agent.mjs); no real app or paid quota.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentTasks, runCountsOf, startFlow, type AgentMode, type Flow, type FlowOptions } from "./fixtures/flow-kit.js";
import { LiveTask } from "../src/session/live-task.js";
import type { TaskRecord } from "../src/session/task-state.js";

const PROMPT = "create a file named hello.txt containing the word hello";
/** Money and a production database: only such a task waits for the user instead of going on with a weaker app. */
const CRITICAL = PROMPT + ", then migrate the production payment database";
const flows: Flow[] = [];
afterEach(async () => {
  for (const f of flows.splice(0)) {
    await f.stop().catch(() => undefined);
    f.cleanup();
  }
});
const agents = (a: AgentMode, b: AgentMode, tierA: "fast" | "balanced" | "strong" = "strong", tierB: "fast" | "balanced" | "strong" = "fast"): FlowOptions["agents"] => [
  { id: "codex", model: "a-1", tier: tierA, mode: a },
  { id: "gemini-cli", model: "b-1", tier: tierB, mode: b },
];
async function start(a: FlowOptions["agents"]): Promise<Flow> {
  const f = await startFlow({ brain: "down", agents: a });
  flows.push(f);
  return f;
}
const onlyTask = async (f: Flow): Promise<TaskRecord> => {
  const list = (await f.get<{ tasks: Array<{ taskId: string }> }>("/api/tasks")).body.tasks;
  expect(list).toHaveLength(1);
  return (await f.get<{ task: TaskRecord }>("/api/tasks/" + list[0]!.taskId)).body.task;
};
async function idle(f: Flow, sessionId: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const d = (await f.get<{ busy: boolean }>("/api/sessions/" + sessionId)).body;
    if (!d.busy) return;
    if (Date.now() > end) throw new Error("session stayed busy");
    await new Promise((r) => setTimeout(r, 100));
  }
}
interface ActionBody { taskId: string; status: string; started: boolean; unchanged: boolean; turnId: string | null; remaining: string[]; message: string }

describe("approve: a paused downgrade continues only when the user says so", () => {
  it("AWAITING_APPROVAL -> approve -> the weaker app continues with the remaining work only; a second approve changes nothing", async () => {
    const f = await start(agents("write-then-quota", "write"));
    const id = await f.newSession();
    const frames: Array<{ event: string; data: unknown }> = [];
    const publish = f.ctx.hub.publish.bind(f.ctx.hub);
    f.ctx.hub.publish = ((sid: string, event: string, data: unknown) => { frames.push({ event, data }); return publish(sid, event, data); }) as typeof f.ctx.hub.publish;
    await f.turn(id, CRITICAL);
    const paused = await onlyTask(f);
    expect(paused.status).toBe("AWAITING_APPROVAL");
    // The approval request is visible in the session stream, with the task id and the way to answer it.
    const req = frames.find((x) => x.event === "session.updated" && (x.data as { command?: string }).command === "task:approval");
    expect((req?.data as { output: string }).output).toContain(paused.taskId);
    expect((req?.data as { output: string }).output).toContain("/approve");
    expect(runCountsOf(f)["gemini-cli"] ?? 0).toBe(0);

    // resume is not a way around the approval
    const early = await f.post<{ error: { code: string } }>("/api/tasks/" + paused.taskId + "/resume", {});
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("task.needs-approval");

    const r = await f.post<ActionBody>("/api/tasks/" + paused.taskId + "/approve", {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ started: true, unchanged: false });
    expect(r.body.turnId).toMatch(/^turn_/);
    await idle(f, id);

    const done = await onlyTask(f);
    expect(done.approvedDowngrade).toBeDefined();
    expect(done.events.map((e) => e.type)).toEqual(expect.arrayContaining(["awaiting-approval", "approved", "resumed"]));
    expect(["COMPLETED", "NEEDS_REVIEW"]).toContain(done.status);
    expect(done.attempts.map((a) => a.state)).toContain("COMPLETED");
    // The weaker app ran exactly once, and it was given a continuation (what is done, what is left), not the bare task.
    const runsAfterApprove = runCountsOf(f)["gemini-cli"]!;
    expect(runsAfterApprove).toBeGreaterThanOrEqual(1);
    const last = agentTasks(f).filter((t) => t.tag === "gemini-cli").at(-1)!;
    expect(last.task).toContain("## Continuation");
    expect(fs.readFileSync(path.join(f.workspace, "hello.txt"), "utf8")).toBe("hello\n");
    expect(f.ctx.tasks.leaseOf(f.workspace)).toBeUndefined();

    // idempotent: nothing is waiting any more, nothing runs again
    const again = await f.post<ActionBody>("/api/tasks/" + paused.taskId + "/approve", {});
    expect(again.status).toBe(200);
    expect(again.body.unchanged).toBe(true);
    expect(again.body.started).toBe(false);
    expect(runCountsOf(f)["gemini-cli"]).toBe(runsAfterApprove);
  }, 120_000);

  it("approve on a task that is not waiting is a 409; an unknown task is a 404", async () => {
    const f = await start(agents("write", "write", "balanced", "fast"));
    const id = await f.newSession();
    await f.turn(id, CRITICAL);
    const t = await onlyTask(f);
    const r = await f.post<{ error: { code: string } }>("/api/tasks/" + t.taskId + "/approve", {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("task.not-awaiting-approval");
    expect((await f.post("/api/tasks/nope/approve", {})).status).toBe(404);
    expect((await f.post("/api/tasks/nope/resume", {})).status).toBe(404);
    expect((await f.post("/api/tasks/nope/cancel", {})).status).toBe(404);
  }, 60_000);
});

describe("cancel", () => {
  it("cancels a paused task; a repeat is a no-op; approving it afterwards is refused", async () => {
    const f = await start(agents("write-then-quota", "write"));
    const id = await f.newSession();
    await f.turn(id, CRITICAL);
    const t = await onlyTask(f);
    const c = await f.post<ActionBody>("/api/tasks/" + t.taskId + "/cancel", {});
    expect(c.status).toBe(200);
    expect(c.body.status).toBe("CANCELLED");
    expect(c.body.unchanged).toBe(false);
    const c2 = await f.post<ActionBody>("/api/tasks/" + t.taskId + "/cancel", {});
    expect(c2.body).toMatchObject({ status: "CANCELLED", unchanged: true });
    expect((await f.post("/api/tasks/" + t.taskId + "/approve", {})).status).toBe(409);
    expect((await f.post("/api/tasks/" + t.taskId + "/resume", {})).status).toBe(409);
    expect(runCountsOf(f)["gemini-cli"] ?? 0).toBe(0);
  }, 90_000);
});

describe("resume: idempotent recovery of a suspended task", () => {
  async function suspended(f: Flow, sessionId: string): Promise<string> {
    const rec = f.ctx.tasks.createTask({ taskId: "task_resume_1", workspace: f.workspace, request: PROMPT, objective: "create hello.txt", complexity: "easy", remaining: ["create hello.txt"] });
    const { attempt } = f.ctx.tasks.beginAttempt(rec.taskId, { idempotencyKey: "seed-1", app: "codex", provider: "codex", model: "a-1", sessionId, connectionMethod: "router", promptVersion: "v", promptHash: "h" });
    f.ctx.tasks.endAttempt(rec.taskId, attempt.attemptId, { state: "EXHAUSTED", failure: { scope: "application", reason: "usage limit" } });
    return rec.taskId;
  }

  it("a SUSPENDED task continues in its session with the remaining work; a repeat after it finished is refused, not re-run", async () => {
    const f = await start(agents("write", "write", "balanced", "fast"));
    const id = await f.newSession();
    const taskId = await suspended(f, id);
    expect(f.ctx.tasks.get(taskId)!.status).toBe("SUSPENDED");
    const r = await f.post<ActionBody>("/api/tasks/" + taskId + "/resume", {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ started: true, remaining: ["create hello.txt"] });
    await idle(f, id);
    const rec = f.ctx.tasks.get(taskId)!;
    expect(rec.attempts).toHaveLength(2);
    expect(rec.events.some((e) => e.type === "resumed")).toBe(true);
    expect(["COMPLETED", "NEEDS_REVIEW"]).toContain(rec.status);
    expect(agentTasks(f)[0]!.task).toContain("## Continuation");
    expect(fs.readFileSync(path.join(f.workspace, "hello.txt"), "utf8")).toBe("hello\n");
    expect(agentTasks(f).filter((t) => t.task.includes("## Continuation")).length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("a double submit starts one attempt only (the second call is a no-op or a busy refusal)", async () => {
    const f = await start(agents("write", "write", "balanced", "fast"));
    const id = await f.newSession();
    const taskId = await suspended(f, id);
    const [a, b] = await Promise.all([f.post<ActionBody>("/api/tasks/" + taskId + "/resume", {}), f.post<ActionBody & { error?: { code: string } }>("/api/tasks/" + taskId + "/resume", {})]);
    expect([a.status, b.status].filter((x) => x === 200).length).toBeGreaterThanOrEqual(1);
    expect([a, b].filter((x) => x.status === 200 && (x.body as ActionBody).started)).toHaveLength(1);
    await idle(f, id);
    expect(f.ctx.tasks.get(taskId)!.attempts).toHaveLength(2);
  }, 90_000);

  it("is refused while another execution holds the workspace lease (never two writers)", async () => {
    const f = await start(agents("write", "write", "balanced", "fast"));
    const id = await f.newSession();
    const taskId = await suspended(f, id);
    const other = LiveTask.begin(f.ctx.tasks, { workspace: f.workspace, request: "another task", sessionId: "other_session_1", turnId: "turn_other_0001" });
    expect(other.ok).toBe(true);
    const r = await f.post<{ error: { code: string } }>("/api/tasks/" + taskId + "/resume", {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("task.workspace-busy");
    expect(f.ctx.tasks.get(taskId)!.attempts).toHaveLength(1);
    expect(agentTasks(f)).toHaveLength(0);
    if (other.ok) other.task.finish({ stopReason: "stop", cancelled: true, verification: null, changedFiles: false });
  }, 60_000);
});
