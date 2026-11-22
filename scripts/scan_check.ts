/**
 * Read-only check of the two scans against THIS machine, with no agent connected, prompted or driven:
 *   npx tsx scripts/scan_check.ts
 * 1. scanDesktopApps (what Settings -> Routing -> Apps "Scan system" runs): install folders, the uninstall registry, shortcuts,
 *    npm globals, running programs, and `--help`/`--version` of the coding agents it finds.
 * 2. scanInventory (Settings -> Routing -> Inventory): local runtimes, model files on disk, apps' own config and model lists.
 * Nothing is written, no model is called, and no secret is printed (the inventory redacts them).
 */
import { lastAgents, scanDesktopApps } from "../packages/server/src/desktop-scan.js";
import { scanInventory } from "../packages/server/src/inventory/index.js";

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
for (const a of apps) console.log(`  [${a.status}] ${a.name} (${a.kind}${a.transport !== null ? ", " + a.transport : ""}) ${a.reasonCode}${a.path !== null ? " @ " + a.path : ""}`);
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
