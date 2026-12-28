/** The autopilot's real dependencies, built from the running server context. */
import { APP_REGISTRY, type DiscoveredApp } from "../desktop-scan.js";
import { benchmarkStoreFor } from "../benchmarks/index.js";
import type { ServerContext } from "../context.js";
import type { InventoryService } from "../inventory/index.js";
import { levelResolver } from "../router/levels.js";
import { blockedOf } from "../router/connect.js";
import type { DesktopManager } from "../router/desktop/index.js";
import { scannedAgents, scannedApps, startScan } from "../routes/router.js";
import { defaultRunnerDeps } from "../benchmarks/routes.js";
import { planRun, RunBodySchema } from "../benchmarks/runner.js";
import { buildCandidates } from "../inventory/index.js";
import { liveExposure } from "./catalog.js";
import type { AutopilotDeps, DesktopService } from "./types.js";

/** How long the autopilot's cli-wiring step waits for a connection probe before it reports the state as it stands. */
export const CLI_CONNECT_WAIT_MS = 45_000;

/** Resolves with the work's value, or undefined after `ms` (or as soon as it fails). The timer never keeps the process alive. */
export function waitAtMost<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    work.then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

export const toScannedApp = (a: DiscoveredApp) => ({
  id: a.id, name: a.name, cli: a.cli !== undefined, desktop: APP_REGISTRY.some((r) => r.id === a.id && r.desktop !== undefined),
  installed: a.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED",
  ...(a.connectability !== undefined ? { connectability: a.connectability } : {}), ...(a.connectabilityNote !== undefined ? { connectabilityNote: a.connectabilityNote } : {}),
});

/** The desktop manager as the narrow service the autopilot uses. */
export function desktopServiceFrom(manager: DesktopManager): DesktopService {
  return {
    list: () => manager.view().map((v) => ({ id: v.id, name: v.name, installed: v.installed, running: v.running, allowed: v.allowed, ready: v.state === "ready" })),
    inspect: async (id, signal) => {
      const r = await manager.inspect(id, signal);
      return r === null ? null : { connectability: r.connectability, reason: r.reason, authState: r.authState };
    },
    connect: async (id, signal) => {
      const r = await manager.connect(id, { trackStarted: true, ...(signal !== undefined ? { signal } : {}) }).finally(() => manager.release(id));
      return { ok: r.ok, reason: r.reason };
    },
  };
}

export function liveDeps(ctx: ServerContext, inventory: InventoryService): AutopilotDeps {
  const store = benchmarkStoreFor(ctx.dataDir);
  return {
    now: () => Date.now(),
    log: (level, message) => ctx.log(level, message),
    stateFile: process.env.VITEST !== undefined && process.env.AUTOPILOT_STATE_IN_TESTS === undefined ? null : ctx.dataDir + "/autopilot-state.json",
    scanApps: async () => {
      await startScan(ctx);
      const versions = new Map(ctx.modelPool.view().agents.map((a) => [a.agentId, a.version]));
      return {
        apps: scannedApps().map(toScannedApp),
        agents: scannedAgents().map((a) => ({ id: a.id, name: a.name, ready: a.ready, version: versions.get(a.id) ?? "?" })),
      };
    },
    inventory: async () => (await inventory.get(true)).apps.filter((a) => a.installed).map((a) => ({ appId: a.appId, appName: a.appName, efforts: a.effortLevels, models: a.models.map((m) => ({ id: m.id, efforts: m.efforts ?? [] })) })),
    benchmarks: {
      lastAttemptAt: () => store.status().lastAttempt?.at ?? null,
      lastAttemptFailed: () => { const tried = Object.values(store.status().lastAttempt?.sources ?? {}); return tried.length > 0 && tried.every((s) => !s.ok); },
      hasScore: (modelId) => store.scoreFor(modelId) !== null,
      refresh: async () => {
        const r = await store.refresh((url, init) => fetch(url, init));
        return { refreshed: r.refreshed, errors: r.errors, skipped: r.skipped };
      },
    },
    level: (key, modelId) => {
      const l = levelResolver.resolve({ key, modelId });
      return { level: l.level, basis: l.basis, unmeasured: l.unmeasured === true };
    },
    connections: {
      view: () => ctx.connections.view().map((c) => { const b = blockedOf(c); return { agentId: c.agentId, name: c.name, state: c.state, note: c.note, ...(b !== null ? { blocked: b } : {}), ...(c.explain !== undefined ? { explain: c.explain } : {}) }; }),
      // Joins the probe the startup connection pass already started. One probe can take minutes (an agent thinking through its
      // own model), so the autopilot waits a short while and then reports the state as it stands: the probe keeps running in the
      // background and its result is saved when it finishes. Without the cap the whole startup report waited (and once timed out).
      connect: (a) => waitAtMost(ctx.connections.connect(a), CLI_CONNECT_WAIT_MS),
    },
    desktop: desktopServiceFrom(ctx.desktop),
    // Connecting types into an app's window: a run nobody asked for leaves that to the first prompt that needs the app.
    desktopOnDemand: true,
    desktopConsent: () => ctx.routerSettings.desktopConsent,
    catalog: () => liveExposure(ctx, inventory),
    quota: () => ctx.router.resting(),
    candidates: async () => {
      const r = ctx.router;
      const report = await inventory.get(false);
      const cs = await buildCandidates(report, { installed: () => r.installed(), resting: () => r.resting(), windowState: (id) => r.windowState(id), poolAgents: () => r.poolAgents(), poolModels: (id) => r.poolModels(id), userAdded: () => ctx.connections.userAdded(), connection: (id) => ctx.connections.view().find((c) => c.agentId === id)?.state, desktop: () => ctx.desktop.readyApps() });
      ctx.modelRouter.noteCandidateWays(cs);
      return cs.map((c) => ({ app: c.app, state: c.state, routable: c.routable, via: c.via }));
    },
    // Planning only: dryRun is forced, so the runner classifies each target and calls nothing.
    internalBenchPlan: async (agentIds) => {
      if (agentIds.length === 0) return [];
      const body = RunBodySchema.parse({ targets: agentIds.slice(0, 20).map((agentId) => ({ kind: "cli", agentId })), dryRun: true });
      const { plan } = await planRun(body, defaultRunnerDeps(ctx.app, ctx));
      return plan.map((p) => ({ label: p.label, cost: p.cost, decision: p.decision, reason: p.reason }));
    },
    brain: async () => {
      const s = ctx.openclaw.settings();
      if (!s.enabled || !s.useBrain) return { enabled: false, healthy: null, note: "the OpenClaw brain is off (nothing to check)" };
      const st = await ctx.openclaw.check();
      // Nothing listens there: the Gateway is optional and starts nothing by itself, so this is no failure and nothing is polled.
      if (st.health?.ok !== true && /fetch failed|ECONNREFUSED|could not reach/i.test(st.health?.error ?? "")) return { enabled: false, healthy: null, note: "the OpenClaw Gateway is not running; prompts are routed by your provider key and the rules" };
      await Promise.race([ctx.openclaw.warmUp(), new Promise<void>((r) => setTimeout(r, 15_000).unref())]);
      const ok = st.health?.ok === true && st.pluginReachable !== false;
      return { enabled: true, healthy: ok, note: ok ? "OpenClaw Gateway healthy" + (st.pluginReachable === true ? ", routing tool reachable" : "") + "; warm-up sent" : "OpenClaw Gateway not healthy" + (st.health?.error !== undefined ? ": " + st.health.error.slice(0, 120) : "") };
    },
  };
}
