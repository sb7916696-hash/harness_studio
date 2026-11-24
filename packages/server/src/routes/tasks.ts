/**
 * GET /api/tasks        the persistent task records, newest first (each routed turn is one task): status, attempts, fallbacks, verification
 * GET /api/tasks/:id    one task with its events
 * The status shown is TaskStore.displayStatus: RUNNING only while an execution is live, COMPLETED only after verification.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TaskDetailResponseSchema, TasksResponseSchema } from "@harness-studio/shared";
import type { ServerContext } from "../context.js";
import { notFound, parseParams, parseQuery } from "../errors.js";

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
}
