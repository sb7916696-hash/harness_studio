/** The autopilot's real dependencies, built from the running server context. */
import { APP_REGISTRY, type DiscoveredApp } from "../desktop-scan.js";
import { benchmarkStoreFor } from "../benchmarks/index.js";
import type { ServerContext } from "../context.js";
import type { InventoryService } from "../inventory/index.js";
import { levelResolver } from "../router/levels.js";
import type { DesktopManager } from "../router/desktop/index.js";
import { scannedAgents, scannedApps, startScan } from "../routes/router.js";
import type { AutopilotDeps, DesktopService } from "./types.js";

export const toScannedApp = (a: DiscoveredApp) => ({
  id: a.id, name: a.name, cli: a.cli !== undefined, desktop: APP_REGISTRY.some((r) => r.id === a.id && r.desktop !== undefined),
  installed: a.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED",
});

/** The desktop manager as the narrow service the autopilot uses. */
export function desktopServiceFrom(manager: DesktopManager): DesktopService {
  return {
    list: () => manager.view().map((v) => ({ id: v.id, name: v.name, installed: v.installed, running: v.running, allowed: v.allowed, ready: v.state === "ready" })),
    connect: async (id, signal) => {
      const r = await manager.connect(id, signal !== undefined ? { signal } : {});
      return { ok: r.ok, reason: r.reason };
    },
  };
}

export function liveDeps(ctx: ServerContext, inventory: InventoryService): AutopilotDeps {
  const store = benchmarkStoreFor(ctx.dataDir);
  return {
    now: () => Date.now(),
    log: (level, message) => ctx.log(level === "error" ? "error" : "warn", message),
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
    connections: { view: () => ctx.connections.view().map((c) => ({ agentId: c.agentId, name: c.name, state: c.state })), connect: (a) => ctx.connections.connect(a) },
    desktop: desktopServiceFrom(ctx.desktop),
    desktopConsent: () => ctx.routerSettings.desktopConsent,
    brain: async () => {
      const s = ctx.openclaw.settings();
      if (!s.enabled || !s.useBrain) return { enabled: false, healthy: null, note: "the OpenClaw brain is off (nothing to check)" };
      const st = await ctx.openclaw.check();
      await Promise.race([ctx.openclaw.warmUp(), new Promise<void>((r) => setTimeout(r, 15_000).unref())]);
      const ok = st.health?.ok === true && st.pluginReachable !== false;
      return { enabled: true, healthy: ok, note: ok ? "OpenClaw Gateway healthy" + (st.pluginReachable === true ? ", routing tool reachable" : "") + "; warm-up sent" : "OpenClaw Gateway not healthy" + (st.health?.error !== undefined ? ": " + st.health.error.slice(0, 120) : "") };
    },
  };
}
