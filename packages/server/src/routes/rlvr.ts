/**
 * GET /api/rlvr/progress   read-only RLVR progress report from the data dir (outcomes, tasks, trajectories). It reads files only:
 * it never creates or rewrites anything (rlvr/progress.ts loadProgressInputs). Query: minSample (default 20), windows (e.g. 7,30).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { parseQuery } from "../errors.js";
import { buildProgressReport, loadProgressInputs } from "../rlvr/index.js";

const Query = z.object({
  minSample: z.coerce.number().int().min(1).max(10_000).default(20),
  windows: z.string().regex(/^\d{1,3}(,\d{1,3}){0,3}$/).default("7,30"),
});

export function registerRlvrRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/rlvr/progress", async (req) => {
    const q = parseQuery(Query, req.query);
    const report = buildProgressReport(loadProgressInputs(ctx.dataDir), { minSample: q.minSample, windowDays: q.windows.split(",").map(Number) });
    return report;
  });
}
