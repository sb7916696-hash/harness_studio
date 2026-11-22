/**
 * ONE real autopilot reconcile on THIS machine, read-only:
 *   npx tsx scripts/autopilot_check.ts
 * Real: the app scan, the device inventory (per-app models and effort), a public benchmark refresh (into an os.tmpdir() folder,
 * never the user's data folder) and the level derivation. Dry-run (prints what it WOULD do, does nothing): CLI wiring, desktop
 * wiring, the OpenClaw brain. No agent is prompted, no window is touched, no secret is read or printed, nothing is written outside
 * the temp folder. The user's own desktop consent and per-app switches are only READ from their settings file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reconcile, emptyState, type AutopilotDeps } from "../packages/server/src/autopilot/index.js";
import { BenchmarkStore } from "../packages/server/src/benchmarks/index.js";
import { APP_REGISTRY, lastAgents, scanDesktopApps, type DiscoveredApp } from "../packages/server/src/desktop-scan.js";
import { scanInventory } from "../packages/server/src/inventory/index.js";
import { levelResolver } from "../packages/server/src/router/levels.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vel-autopilot-check-"));
const store = BenchmarkStore.inDataDir(tmp);
levelResolver.configure({ score: (id) => store.scoreFor(id), sources: (id) => store.scoreDetail(id)?.sources.map((s) => s.id) ?? [] });

// The user's consent, read only.
let consent = false;
let allowed: Record<string, boolean> = {};
try {
  const doc = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".harness", "settings.json"), "utf8")) as { router?: { desktopConsent?: boolean; desktopAllowed?: Record<string, boolean> } };
  consent = doc.router?.desktopConsent === true;
  allowed = doc.router?.desktopAllowed ?? {};
} catch { /* no settings file: consent is off */ }

let apps: DiscoveredApp[] = [];
const deps: AutopilotDeps = {
  now: () => Date.now(),
  log: (level, m) => console.log("  [" + level + "] " + m),
  stateFile: null,
  dryRun: true,
  scanApps: async () => {
    apps = await scanDesktopApps();
    return {
      apps: apps.map((a) => ({ id: a.id, name: a.name, cli: a.cli !== undefined, desktop: APP_REGISTRY.some((r) => r.id === a.id && r.desktop !== undefined), installed: a.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED" })),
      agents: lastAgents.map((a) => ({ id: a.id, name: a.name, ready: a.ready, version: a.version ?? "?" })),
    };
  },
  inventory: async () => {
    const r = await scanInventory({ installedApps: lastAgents.map((a) => ({ id: a.id, name: a.name, path: a.path })) });
    return r.apps.filter((a) => a.installed).map((a) => ({ appId: a.appId, appName: a.appName, efforts: a.effortLevels, models: a.models.map((m) => ({ id: m.id, efforts: m.efforts ?? [] })) }));
  },
  benchmarks: {
    lastAttemptAt: () => store.status().lastAttempt?.at ?? null,
    hasScore: (id) => store.scoreFor(id) !== null,
    refresh: async () => {
      const r = await store.refresh((url, init) => fetch(url, init));
      return { refreshed: r.refreshed, errors: r.errors, skipped: r.skipped };
    },
  },
  level: (key, modelId) => {
    const l = levelResolver.resolve({ key, modelId });
    return { level: l.level, basis: l.basis, unmeasured: l.unmeasured === true };
  },
  connections: { view: () => [], connect: async () => undefined },
  desktop: {
    list: () => APP_REGISTRY.filter((r) => r.desktop !== undefined).map((r) => {
      const hit = apps.find((a) => a.id === r.id);
      return { id: r.id, name: r.name, installed: hit !== undefined && hit.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED", running: hit?.running === true, allowed: allowed[r.id] ?? consent, ready: false };
    }),
    connect: async () => ({ ok: false, reason: "dry run" }),
  },
  desktopConsent: () => consent,
  brain: async () => ({ enabled: false, healthy: null, note: "dry run: would check the OpenClaw Gateway and send the warm-up (nothing sent)" }),
  timeoutMs: { scan: 300_000, inventory: 300_000 },
};

const t0 = Date.now();
console.log("autopilot_check: one real reconcile, read-only (benchmark cache in " + tmp + ")");
const { report } = await reconcile(deps, emptyState(), {}, { trigger: "manual", force: true, signal: new AbortController().signal });
console.log("\n== report (" + Math.round((Date.now() - t0) / 1000) + " s) ==");
for (const s of report.steps) console.log("[" + s.status.padEnd(7) + "] " + s.step.padEnd(15) + String(s.durationMs).padStart(7) + " ms  " + s.summary);
const l = report.levels;
console.log("\nlevels: " + l.total + " models, " + l.measured + " measured, " + l.estimated + " estimated, " + l.unmeasured + " unmeasured, " + l.manual + " manual");
console.log("new apps (" + report.new.apps.length + "): " + report.new.apps.map((a) => a.name).join(", "));
const byApp = new Map<string, string[]>();
for (const m of report.new.models) byApp.set(m.appId, [...(byApp.get(m.appId) ?? []), m.modelId + " " + m.level.toUpperCase() + " (" + m.basis + ")"]);
console.log("new models (" + report.new.models.length + "):");
for (const [app, ms] of byApp) console.log("  " + app + ": " + ms.slice(0, 12).join("; ") + (ms.length > 12 ? "; ... +" + (ms.length - 12) + " more" : ""));
console.log("desktop consent (read from your settings): " + consent + "; waiting items: sign-in " + report.facts.signInNeeded.length + ", failing sources " + report.facts.failingSources.length + ", desktop apps " + report.facts.desktopApps);
fs.rmSync(tmp, { recursive: true, force: true });
