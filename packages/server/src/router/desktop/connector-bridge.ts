/**
 * The bridge between the generic desktop probes (src/connectors/probes/desktop.ts, planner planDesktop) and the product's drivers.
 *
 *  - `uiaSniffDriver` wraps a DesktopDriver as the connector layer's UiaSniffDriver (one read-only snapshot: node count, editable
 *    controls, buttons). It never types, clicks or focuses.
 *  - `planForApp` = probeDesktop + planDesktop: CDP (already open, or a relaunch with --remote-debugging-port / the WebView2 variable)
 *    ranks before UI Automation, and the human-like last resort comes after both.
 *  - `desktopWaysFromPlan` maps the plan to the product's two desktop ways for the ease ranking (connection-ease.ts).
 *  - `honestReason` turns a plan into the sentence shown for an app that cannot be driven (connectabilityOf's free text before).
 */
import path from "node:path";
import { listInstallFiles, planDesktop, probeDesktop, realDeps, type ConnectionPlan, type ConnectorDeps, type DesktopEvidence, type DesktopTarget, type UiaSniffDriver } from "../../connectors/index.js";
import type { DesktopDriver } from "./driver.js";
import { chooseWindow } from "./heuristics.js";
import { lookupFramework, type FrameworkSeed } from "./knowledge.js";

export function uiaSniffDriver(driver: DesktopDriver): UiaSniffDriver {
  return {
    async sniff(target) {
      if (!driver.supported().ok) return null;
      const exe = path.basename(target.exePath);
      const windows = await driver.listWindows({ ...(target.pid !== undefined ? { pids: [target.pid] } : { exe }) });
      const win = chooseWindow(windows);
      if (win === null) return null;
      const snap = await driver.snapshot(win, { maxNodes: 400, maxDepth: 12 });
      const byType: Record<string, number> = {};
      for (const n of snap.nodes) byType[n.type] = (byType[n.type] ?? 0) + 1;
      const editable = snap.nodes.filter((n) => (n.type === "Edit" || n.type === "Document") && n.readOnly !== true && n.enabled).length;
      return { windowTitle: snap.title, nodeCount: snap.nodes.length, byType, editable, buttons: byType["Button"] ?? 0, truncated: snap.truncated };
    },
  };
}

export interface DesktopPlanResult {
  evidence: DesktopEvidence;
  plan: ConnectionPlan;
  /** File names seen in the install folder (one level plus resources/lib/locales/runtime). */
  files: string[];
  /** Which source decided the first framework (registry seed > cookbook signatures). */
  decidedBy: "registry-seed" | "cookbook" | "none";
}

export async function planForApp(target: DesktopTarget, opts: { driver?: DesktopDriver; deps?: ConnectorDeps; relaunchPort?: number; timeoutMs?: number; cdpPorts?: number[]; seed?: FrameworkSeed | null } = {}): Promise<DesktopPlanResult> {
  const deps = opts.deps ?? realDeps();
  const evidence = await probeDesktop(target, deps, { timeoutMs: opts.timeoutMs ?? 4000, ...(opts.driver !== undefined ? { uia: uiaSniffDriver(opts.driver) } : {}), ...(opts.cdpPorts !== undefined ? { cdpPorts: opts.cdpPorts } : {}) });
  // One lookup: the registry seed (if the entry names a framework) first, the cookbook's folder/window-class signatures after it.
  const looked = lookupFramework(evidence.frameworks, opts.seed);
  const merged: DesktopEvidence = { ...evidence, frameworks: looked.frameworks };
  const plan = planDesktop(merged, opts.relaunchPort !== undefined ? { relaunchPort: opts.relaunchPort } : {});
  return { evidence: merged, plan, files: [...listInstallFiles(target.exePath, deps)], decidedBy: looked.decidedBy };
}

export type ProductDesktopWay = "electron-cdp" | "uia";

/** The plan's ways in order, restricted to what the ease ranking knows (CDP kinds count as electron-cdp). */
export function desktopWaysFromPlan(plan: ConnectionPlan): Array<{ way: ProductDesktopWay; ready: PlannedReady; reason: string }> {
  const out: Array<{ way: ProductDesktopWay; ready: PlannedReady; reason: string }> = [];
  for (const w of plan.ways) {
    const way: ProductDesktopWay | null = w.mechanism === "electron-cdp" || w.mechanism === "webview2-cdp" || w.mechanism === "browser-cdp" ? "electron-cdp" : w.mechanism === "uia" ? "uia" : null;
    if (way !== null && !out.some((o) => o.way === way)) out.push({ way, ready: w.ready, reason: w.label + (w.explain[0] !== undefined ? " (" + w.explain[0] + ")" : "") });
  }
  return out;
}
type PlannedReady = ConnectionPlan["ways"][number]["ready"];

/** The sentence for an app that cannot be driven (or only blindly): from the evidence, never a generic phrase. */
export function honestReason(plan: ConnectionPlan): string {
  if (plan.unconnectable !== null) return plan.unconnectable;
  const first = plan.ways[0];
  return first === undefined ? "no way found" : "ways found: " + plan.ways.map((w) => w.mechanism).join(" > ") + "; first: " + first.label;
}
