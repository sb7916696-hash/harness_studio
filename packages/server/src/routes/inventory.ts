/**
 * GET /api/inventory: every model this computer can reach (see inventory/index.ts).
 * POST /api/inventory/refresh: scans again now. The report is cached for five minutes, and the
 * scan runs async with a time limit, so the server is never blocked by it.
 */
import type { FastifyInstance } from "fastify";
import type { FoundCliAgent } from "../agents.js";
import { buildCandidates, InventoryService, redactDeep, toWireCandidates, type AppModelInput, type CandidateDeps, type InventoryOptions } from "../inventory/index.js";

/** What the route needs from the server context: the model pool's list, already discovered. */
export interface InventoryContext {
  /** The router (optional): installed apps, resting models, time windows and the pool's tiers, for candidates. */
  router?: Pick<CandidateDeps, "resting" | "windowState" | "poolAgents" | "poolModels"> & { installed(): Promise<FoundCliAgent[]> };
  /** The OpenClaw service (optional): the Gateway is read only when the user enabled it. */
  openclaw?: { settings(): { enabled: boolean; useProvider: boolean }; client(timeoutMs?: number): { models(call?: { timeoutMs?: number }): Promise<Array<{ id: string }>> } };
  /** The connections (optional): CLIs the user added by command are listed as candidates (Connections.userAdded()). */
  connections?: { userAdded(): Array<{ id: string; name: string; state: string; transport: string | null }>; view?(): Array<{ agentId: string; state: string }> };
  /** The desktop manager (optional): allowed and connected apps become candidates. */
  desktop?: { readyApps(): Array<{ id: string; name: string }> };
  /** The model router (optional): told which way each candidate chose and why, so its ranking explains it. */
  modelRouter?: { noteCandidateWays(cs: Array<{ app: string; way?: string | undefined; wayReason?: string | undefined }>): void };
  modelPool: { view(): { models: Array<{ agentId: string; modelId: string; label: string; access: string; contextWindow: number | null; tools: boolean | null; reasoning: boolean | null; gone: boolean; state: string; reason: string; probe?: { ok: boolean } }>; agents: Array<{ agentId: string; name: string }> } };
}

/** The pool's models as the inventory's input: no model is called, the pool's own list is reused. */
export function poolAsAppModels(ctx: InventoryContext): AppModelInput[] {
  const view = ctx.modelPool.view();
  const names = new Map(view.agents.map((a) => [a.agentId, a.name]));
  return view.models.filter((m) => !m.gone).map((m) => ({
    appId: m.agentId, appName: names.get(m.agentId) ?? m.agentId, modelId: m.modelId, label: m.label,
    access: (["free", "login", "paid", "unknown"].includes(m.access) ? m.access : "unknown") as AppModelInput["access"],
    contextWindow: m.contextWindow, tools: m.tools, reasoning: m.reasoning,
    tested: m.probe === undefined ? null : m.probe.ok ? "ok" : "failed", failedReason: m.state === "failed" ? m.reason : "",
  }));
}

/** Scan inputs that come from the running server: installed apps (the router's cached scan) and the Gateway, when enabled. */
export async function liveOptions(ctx: InventoryContext): Promise<InventoryOptions> {
  const out: InventoryOptions = { appModels: poolAsAppModels(ctx) };
  if (ctx.router !== undefined) {
    try { out.installedApps = (await ctx.router.installed()).map((a) => ({ id: a.id, name: a.name, path: a.path })); } catch { /* apps stay unprofiled */ }
  }
  // Only when the Gateway is used as a model provider: a routing-only Gateway has no /v1/models, and its absence is not a fault.
  if (ctx.openclaw !== undefined && ctx.openclaw.settings().enabled && ctx.openclaw.settings().useProvider) {
    const oc = ctx.openclaw;
    out.gatewayModels = () => oc.client(4000).models({ timeoutMs: 4000 });
  }
  return out;
}

export function registerInventoryRoutes(app: FastifyInstance, ctx: InventoryContext, overrides: () => InventoryOptions = () => ({})): InventoryService {
  const service = new InventoryService(async () => ({ ...(await liveOptions(ctx)), ...overrides() }));
  app.get("/api/inventory", async () => service.get(false));
  app.post("/api/inventory/refresh", async () => service.get(true));
  // Router candidates from the inventory plus the router's live state: state, via, tier and window are read, not set.
  app.get("/api/inventory/candidates", async (_req, reply) => {
    if (ctx.router === undefined) return reply.code(404).send({ error: "The router is not available here." });
    const report = await service.get(false);
    const r = ctx.router; // methods live on the prototype, so each is bound, not spread
    const candidates = await buildCandidates(report, { installed: () => r.installed(), resting: () => r.resting(), windowState: (id) => r.windowState(id), poolAgents: () => r.poolAgents(), poolModels: (id) => r.poolModels(id), userAdded: () => ctx.connections?.userAdded() ?? [], connection: (id) => ctx.connections?.view?.().find((c) => c.agentId === id)?.state, ...(ctx.desktop !== undefined ? { desktop: () => ctx.desktop!.readyApps() } : {}) });
    ctx.modelRouter?.noteCandidateWays(candidates);
    return redactDeep({ generatedAt: report.generatedAt, candidates, wire: toWireCandidates(candidates) });
  });
  return service;
}
