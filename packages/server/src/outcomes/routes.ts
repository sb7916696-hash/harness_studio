/**
 * GET  /api/outcomes              recent outcomes (newest first; filters app, model, intent, level, result, limit)
 * GET  /api/reliability           per-(app, model, intent, level) smoothed, decayed scores
 * POST /api/outcomes              record one outcome (the harness's own verification verdict)
 * GET  /api/outcomes/triage.jsonl labelled rows for a later triage-model training round
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { parseBody, parseQuery } from "../errors.js";
import { attachOutcomeLedger, ledgerFor } from "./index.js";
import { OutcomeInputSchema } from "./types.js";

const FilterSchema = z.object({
  app: z.string().optional(), model: z.string().optional(), intent: z.string().optional(), level: z.string().optional(), result: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

export function registerOutcomeRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const ledger = ledgerFor(ctx.dataDir);
  attachOutcomeLedger(ctx.router, ledger);

  app.get("/api/outcomes", async (req) => {
    const q = parseQuery(FilterSchema, req.query);
    return { total: ledger.count(), outcomes: ledger.list(Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined))) };
  });
  app.get("/api/reliability", async (req) => {
    const { limit: _limit, result: _result, ...q } = parseQuery(FilterSchema, req.query);
    return { reliability: ledger.reliability(Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined))) };
  });
  app.post("/api/outcomes", async (req, reply) => {
    const body = parseBody(OutcomeInputSchema, req.body);
    return reply.code(201).send({ outcome: ledger.record(body) });
  });
  app.get("/api/outcomes/triage.jsonl", async (_req, reply) => reply.type("application/x-ndjson").send(ledger.triageJsonl()));
}
