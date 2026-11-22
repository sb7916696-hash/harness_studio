/**
 * GET /api/performance: aggregates over the real outcome ledger, the routing brain's own counters, and each app's
 * window / rest / spend facts. Read-only; cached for a few seconds so polling stays cheap.
 */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import { ledgerFor } from "../outcomes/index.js";
import { windowStatus } from "../router/window-scheduler.js";
import { aggregate, type PerfRow, type PerformanceAggregates } from "./aggregate.js";

export { aggregate, percentile } from "./aggregate.js";

const CACHE_MS = 4000;

export interface AppQuota {
  appId: string;
  name: string;
  window: null | {
    minutes: number | null; kind: string; confidence: string; phase: string;
    /** null when the window length is not known (never read as unlimited). */
    minutesLeft: number | null; usedUp: boolean; startedAt: number | null; expiresAt: number | null; reopensAt: number | null;
  };
  rest: null | { key: string; reason: string; until: number };
}

export interface PerformanceView extends PerformanceAggregates {
  generatedAt: number;
  brain: {
    enabled: boolean; useBrain: boolean; decisions: number; fallbacks: number;
    /** null until a brain call has been made. */
    fallbackRate: number | null;
    lastDecision: { at: number; latencyMs: number; intent: string; level: string; decision: string } | null;
    warmUp: { state: string; at: number; latencyMs?: number } | null;
    /** The service keeps only the last decision, so there is no latency distribution to show. */
    latencyHistory: "not kept";
  };
  quota: {
    apps: AppQuota[];
    otherRests: Array<{ key: string; reason: string; until: number }>;
    limits: { allowPaid: boolean; localOnly: boolean; maxTokensPerTask: number | null; maxTokensPerDay: number | null };
    today: { tokens: number; unknownCalls: number };
  };
}

type Ctx = Pick<ServerContext, "openclaw" | "router" | "modelPool" | "routerSettings" | "store">;

export async function buildPerformance(ctx: Ctx, rows: readonly PerfRow[], now: number = Date.now()): Promise<PerformanceView> {
  const agg = aggregate(rows, now);
  const status = await ctx.openclaw.status();
  const brainCalls = status.decisions + status.fallbacks;
  const resting = ctx.router.resting();
  const apps: AppQuota[] = ctx.modelPool.view().agents.map((a) => {
    const w = ctx.router.windowState(a.agentId);
    const s = w === undefined ? null : windowStatus(w, now);
    const rest = resting.find((r) => r.key === a.agentId + "/*" || r.key === a.agentId || r.key === a.agentId + "/worker");
    return {
      appId: a.agentId, name: a.name,
      window: w === undefined || s === null ? null : {
        minutes: w.minutes, kind: w.kind, confidence: w.confidence, phase: s.phase,
        minutesLeft: s.remainingMs === null ? null : Math.ceil(s.remainingMs / 60_000), usedUp: s.phase === "exhausted",
        startedAt: w.startedAt, expiresAt: s.expiresAt, reopensAt: s.reopensAt,
      },
      rest: rest === undefined ? null : { key: rest.key, reason: rest.reason, until: rest.until },
    };
  });
  const taken = new Set(apps.filter((a) => a.rest !== null).map((a) => a.rest!.key));
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return {
    ...agg, generatedAt: now,
    brain: {
      enabled: status.enabled, useBrain: status.useBrain, decisions: status.decisions, fallbacks: status.fallbacks,
      fallbackRate: brainCalls === 0 ? null : status.fallbacks / brainCalls,
      lastDecision: status.lastDecision === null ? null : { at: status.lastDecision.at, latencyMs: status.lastDecision.latencyMs, intent: status.lastDecision.intent, level: status.lastDecision.level, decision: status.lastDecision.decision },
      warmUp: status.warmUp === null ? null : { state: status.warmUp.state, at: status.warmUp.at, ...(status.warmUp.latencyMs !== undefined ? { latencyMs: status.warmUp.latencyMs } : {}) },
      latencyHistory: "not kept",
    },
    quota: {
      apps,
      otherRests: resting.filter((r) => !taken.has(r.key)).slice(0, 100).map((r) => ({ key: r.key, reason: r.reason, until: r.until })),
      limits: { ...ctx.routerSettings.limits },
      today: ctx.store.sumTokensSince(midnight.getTime()),
    },
  };
}

export function registerPerformanceRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const ledger = ledgerFor(ctx.dataDir);
  let cache: { at: number; count: number; value: PerformanceView } | null = null;
  app.get("/api/performance", async () => {
    const now = Date.now();
    if (cache !== null && now - cache.at < CACHE_MS && cache.count === ledger.count()) return cache.value;
    // list() is newest first; the aggregate wants oldest first (it keeps the newest rows when bounding).
    const value = await buildPerformance(ctx, ledger.list({ limit: 1_000_000 }).reverse(), now);
    cache = { at: now, count: ledger.count(), value };
    return value;
  });
}
