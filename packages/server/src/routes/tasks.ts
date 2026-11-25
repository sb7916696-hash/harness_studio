/**
 * GET /api/tasks        the persistent task records, newest first (each routed turn is one task): status, attempts, fallbacks, verification
 * GET /api/tasks/:id    one task with its events
 * POST /api/tasks/:id/approve  the user approves the lower-quality continuation a paused (AWAITING_APPROVAL) task is waiting for, and it continues
 * POST /api/tasks/:id/resume   idempotent recovery of a SUSPENDED / INTERRUPTED task: only the remaining work, with the continuity payload
 * POST /api/tasks/:id/cancel   stops the task (and its live turn)
 * The status shown is TaskStore.displayStatus: RUNNING only while an execution is live, COMPLETED only after verification.
 * Resume and approve never run beside another execution: a held workspace lease is a 409, not a queue.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TaskDetailResponseSchema, TasksResponseSchema } from "@harness-studio/shared";
import type { ServerContext } from "../context.js";
import { conflict, notFound, parseParams, parseQuery, sendParsed } from "../errors.js";

// Defined here on purpose: packages/shared is owned by another change set.
const TaskActionParams = z.object({ id: z.string().min(1).max(120) });
export const TaskActionResponseSchema = z.object({
  taskId: z.string(),
  /** The status after the call (TaskStore.displayStatus). */
  status: z.string(),
  /** True when this call started a new attempt (a turn in the task's session). */
  started: z.boolean(),
  /** True when the call changed nothing because the thing was already done (idempotent repeat). */
  unchanged: z.boolean(),
  turnId: z.string().nullable(),
  /** What the new attempt continues with: the saved remaining work (empty when it is only a cancel). */
  remaining: z.array(z.string()),
  message: z.string(),
});
export type TaskActionResponse = z.infer<typeof TaskActionResponseSchema>;

export function registerTaskRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/tasks", async (req) => {
    const { limit } = parseQuery(z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }), req.query);
    const tasks = ctx.tasks.list().slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    return TasksResponseSchema.parse({ tasks: tasks.map((t) => ({ taskId: t.taskId, workspace: t.workspace, request: t.request.slice(0, 200), complexity: t.complexity, status: ctx.tasks.displayStatus(t.taskId), createdAt: t.createdAt, updatedAt: t.updatedAt, attempts: t.attempts.length, fallbacks: t.fallbacks.length, verification: t.finalVerification?.status ?? null, note: t.note })) });
  });
  app.get("/api/tasks/:id", async (req) => {
    const { id } = parseParams(z.object({ id: z.string().min(1).max(120) }), req.params);
    const t = ctx.tasks.get(id);
    if (t === undefined) throw notFound("no such task");
    return TaskDetailResponseSchema.parse({ task: { ...t, status: ctx.tasks.displayStatus(id) } });
  });

  const sessionOf = (taskId: string) => {
    const t = ctx.tasks.get(taskId);
    const sid = [...(t?.attempts ?? [])].reverse().find((a) => a.sessionId !== null)?.sessionId ?? null;
    if (sid === null) throw conflict("task.no-session", "this task has no session to continue in");
    try {
      return ctx.sessions.require(sid);
    } catch {
      throw conflict("task.session-gone", "the session this task ran in no longer exists");
    }
  };
  const view = (taskId: string, over: Partial<TaskActionResponse>): TaskActionResponse => {
    const t = ctx.tasks.get(taskId)!;
    return TaskActionResponseSchema.parse({ taskId, status: ctx.tasks.displayStatus(taskId), started: false, unchanged: false, turnId: null, remaining: [...t.remaining], message: "", ...over });
  };
  /** Continues the task in its own session. Never runs beside another execution. */
  const continueTask = (taskId: string, approved: boolean): TaskActionResponse => {
    const r = ctx.tasks.recoverable(taskId);
    if (!r.ok) {
      if (r.code === "live") return view(taskId, { unchanged: true, message: "an attempt of this task is already running" });
      throw conflict(r.code === "lease" ? "task.workspace-busy" : "task.not-recoverable", r.reason);
    }
    const runtime = sessionOf(taskId);
    const res = runtime.resumeTask(taskId, approved);
    if ("refused" in res) throw conflict("task.session-busy", res.refused);
    return view(taskId, { started: true, turnId: res.turnId, message: "continuing with the remaining work only" });
  };

  app.post("/api/tasks/:id/approve", async (req, reply) => {
    const { id } = parseParams(TaskActionParams, req.params);
    const t = ctx.tasks.get(id);
    if (t === undefined) throw notFound("no such task");
    if (t.status !== "AWAITING_APPROVAL") {
      if (t.approvedDowngrade !== undefined) return sendParsed(reply, TaskActionResponseSchema, view(id, { unchanged: true, message: "already approved" }));
      throw conflict("task.not-awaiting-approval", "task " + id + " is " + ctx.tasks.displayStatus(id) + ": nothing is waiting for approval");
    }
    // Check everything that can refuse BEFORE recording the approval, so a refused call leaves nothing half done.
    const r = ctx.tasks.recoverable(id);
    if (!r.ok && r.code !== "live") throw conflict(r.code === "lease" ? "task.workspace-busy" : "task.not-recoverable", r.reason);
    sessionOf(id);
    ctx.tasks.approve(id);
    return sendParsed(reply, TaskActionResponseSchema, continueTask(id, true));
  });

  app.post("/api/tasks/:id/resume", async (req, reply) => {
    const { id } = parseParams(TaskActionParams, req.params);
    const t = ctx.tasks.get(id);
    if (t === undefined) throw notFound("no such task");
    // A paused task that waits for the user's approval is not resumed around it.
    if (t.status === "AWAITING_APPROVAL" && t.approvedDowngrade === undefined) throw conflict("task.needs-approval", "task " + id + " waits for the user's approval of a lower-quality continuation: approve it first");
    return sendParsed(reply, TaskActionResponseSchema, continueTask(id, t.approvedDowngrade !== undefined && t.status === "AWAITING_APPROVAL"));
  });

  app.post("/api/tasks/:id/cancel", async (req, reply) => {
    const { id } = parseParams(TaskActionParams, req.params);
    const t = ctx.tasks.get(id);
    if (t === undefined) throw notFound("no such task");
    if (t.status === "CANCELLED") return sendParsed(reply, TaskActionResponseSchema, view(id, { unchanged: true, message: "already cancelled" }));
    if (t.status === "COMPLETED") throw conflict("task.completed", "task " + id + " is completed: nothing to cancel");
    // A live turn of this task is stopped first, then the record is cancelled (attempt STOPPED, lease released).
    const live = t.attempts.some((a) => a.state === "RUNNING" || a.state === "STARTING");
    if (live) {
      const sid = [...t.attempts].reverse().find((a) => a.sessionId !== null)?.sessionId ?? null;
      if (sid !== null) ctx.sessions.peek(sid)?.abort();
    }
    ctx.tasks.cancel(id);
    return sendParsed(reply, TaskActionResponseSchema, view(id, { message: "cancelled" }));
  });
}
