/**
 * Read-only check of the two scans against THIS machine, with no agent connected, prompted or driven:
 *   npx tsx scripts/scan_check.ts
 * 1. scanDesktopApps (what Settings -> Routing -> Apps "Scan system" runs): install folders, the uninstall registry, shortcuts,
 *    npm globals, running programs, and `--help`/`--version` of the coding agents it finds.
 * 2. scanInventory (Settings -> Routing -> Inventory): local runtimes, model files on disk, apps' own config and model lists.
 * Nothing is written, no model is called, and no secret is printed (the inventory redacts them).
 */
import { CLI_AGENTS } from "../packages/server/src/agents.js";
import { lastAgents, scanDesktopApps } from "../packages/server/src/desktop-scan.js";
import { buildExposure, scanInventory } from "../packages/server/src/inventory/index.js";

const started = Date.now();
console.log("== 1. desktop scan ==");
const steps: string[] = [];
const apps = await scanDesktopApps((p) => {
  if (steps.at(-1) !== p.step) steps.push(p.step);
});
console.log("took", Math.round((Date.now() - started) / 1000), "s;", apps.length, "entries; steps:", steps.join(" | "));
const byStatus: Record<string, number> = {};
for (const a of apps) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
console.log("by status:", JSON.stringify(byStatus));
for (const a of apps) console.log(`  [${a.status}] ${a.connectability ?? "?"} ${a.name} (${a.kind}${a.transport !== null ? ", " + a.transport : ""}) ${a.reasonCode}${a.path !== null ? " @ " + a.path : ""}${a.connectability === "UNCONNECTABLE" ? " -- " + a.connectabilityNote : ""}`);
const byConn: Record<string, number> = {};
for (const a of apps) byConn[a.connectability ?? "?"] = (byConn[a.connectability ?? "?"] ?? 0) + 1;
console.log("by connectability:", JSON.stringify(byConn));
console.log("coding agents found:", lastAgents.map((a) => a.id + (a.version ? "@" + a.version : "")).join(", ") || "none");

console.log("\n== 2. device inventory ==");
const t2 = Date.now();
const report = await scanInventory({ installedApps: lastAgents.map((a) => ({ id: a.id, name: a.name, path: a.path })) });
console.log("took", Math.round((Date.now() - t2) / 1000), "s;", report.summary.headline);
console.log("totals:", JSON.stringify(report.summary.totals));
console.log("incomplete:", report.partial ?? false, "| notes:", report.warnings.length);
for (const w of report.warnings.slice(0, 8)) console.log("  note:", w);
console.log("apps profiled:", report.apps.length);
for (const p of report.apps) {
  console.log(`  ${p.appName}: installed=${p.installed} version=${p.version ?? "?"} models=${p.modelCount} providers=${p.providers.length} effort=[${p.effortLevels.join(",")}]${p.effortSource ? " (" + p.effortSource + ")" : ""} default=${p.defaultModel ?? "-"}`);
  for (const w of p.warnings.slice(0, 2)) console.log("     warning:", w);
}

console.log("\n== 3. applications, providers and models, tracked separately ==");
const selection = (id: string) => { const d = CLI_AGENTS.find((x) => x.id === id); return d === undefined ? { supported: false, basis: "no control interface selects models" } : d.modelArgs !== undefined ? { supported: true, basis: "its own help documents a model option" } : { supported: false, basis: "its help documents no model option" }; };
const exposure = buildExposure({ report, scan: apps, pool: [], desktop: [], providers: [], resting: [], selection, codingAgents: new Set(CLI_AGENTS.map((d) => d.id)) });
console.log("summary:", JSON.stringify(exposure.summary));
for (const a of exposure.applications) console.log(`  app ${a.appId}: ${a.kind} ${a.connectability} via=${a.connectionMethod ?? "-"} models=${a.modelCount} selection=${a.modelSelection.supported ? "yes" : "no"} (${a.modelSelection.basis})`);
for (const p of exposure.providers.slice(0, 12)) console.log(`  provider ${p.providerId}: ${p.kind} auth=${p.auth} reachable=${p.reachable} exposedBy=${p.exposedBy.join(",")}`);
console.log("  models:", exposure.models.length, "(first 5):", exposure.models.slice(0, 5).map((m) => m.application + "/" + m.modelId + (m.selectable ? " [selectable]" : "")).join(" | "));
