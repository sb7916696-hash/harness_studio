/**
 * GET /api/rlvr/progress   read-only RLVR progress report from the data dir (outcomes, tasks, trajectories). It reads files only:
 * it never creates or rewrites anything (rlvr/progress.ts loadProgressInputs). Query: minSample (default 20), windows (e.g. 7,30).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { parseQuery } from "../errors.js";
import path from "node:path";
import { buildProgressReport, loadProgressInputs } from "../rlvr/index.js";
import { buildExport, loadEvalRequests } from "../session/rlvr-export.js";

const Query = z.object({
  minSample: z.coerce.number().int().min(1).max(10_000).default(20),
  windows: z.string().regex(/^\d{1,3}(,\d{1,3}){0,3}$/).default("7,30"),
});

const ExportQuery = z.object({
  salt: z.string().min(1).max(64).default("rlvr-export-v1"),
  devFraction: z.coerce.number().min(0).max(0.5).default(0.1),
  heldoutFraction: z.coerce.number().min(0).max(0.5).default(0.1),
});

export function registerRlvrRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/rlvr/progress", async (req) => {
    const q = parseQuery(Query, req.query);
    const report = buildProgressReport(loadProgressInputs(ctx.dataDir), { minSample: q.minSample, windowDays: q.windows.split(",").map(Number) });
    return report;
  });

  // GET /api/rlvr/export/report: what an export would contain (counts, split sizes, warnings). Read-only and rows-free: no prompt text leaves
  // the server here. The files themselves are written by `scripts/rlvr/export_dataset.ts` (docs/engineering/RLVR_DATASET_SCHEMA.md).
  app.get("/api/rlvr/export/report", async (req) => {
    const q = parseQuery(ExportQuery, req.query);
    const evalRequests = loadEvalRequests([path.join(process.cwd(), "scripts", "live", "eval_set.json"), path.join(process.cwd(), "scripts", "live", "eval_set_extra.json")]);
    return buildExport(loadProgressInputs(ctx.dataDir), { salt: q.salt, devFraction: q.devFraction, heldoutFraction: q.heldoutFraction, evalRequests }).report;
  });
}
