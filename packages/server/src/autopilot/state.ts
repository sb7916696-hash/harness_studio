/** The autopilot's memory: atomic writes, and a torn or foreign file is ignored (the run then counts as a first run). */
import fs from "node:fs";
import path from "node:path";
import type { AutopilotState, StoredRunCache } from "./types.js";

export const emptyState = (): AutopilotState => ({ version: 1, lastRunAt: null, lastReport: null, apps: {}, models: {}, stepSuccess: {}, sourceFailures: {}, desktopAttempts: {} });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readCache(v: unknown): StoredRunCache | undefined {
  if (!isObj(v)) return undefined;
  const out: StoredRunCache = {};
  const scan = v.scan;
  if (isObj(scan) && typeof scan.at === "number" && isObj(scan.out) && Array.isArray(scan.out.apps) && Array.isArray(scan.out.agents)) {
    out.scan = { at: scan.at, out: { apps: scan.out.apps, agents: scan.out.agents } as NonNullable<StoredRunCache["scan"]>["out"] };
  }
  const inv = v.inventory;
  if (isObj(inv) && typeof inv.at === "number" && Array.isArray(inv.out)) out.inventory = { at: inv.at, out: inv.out as NonNullable<StoredRunCache["inventory"]>["out"] };
  return out.scan !== undefined || out.inventory !== undefined ? out : undefined;
}

export function loadState(file: string | null): AutopilotState {
  if (file === null) return emptyState();
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isObj(raw) || raw.version !== 1) return emptyState();
    const base = emptyState();
    return {
      version: 1,
      lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : null,
      lastReport: isObj(raw.lastReport) && Array.isArray(raw.lastReport.steps) ? (raw.lastReport as unknown as AutopilotState["lastReport"]) : null,
      ...(readCache(raw.cache) !== undefined ? { cache: readCache(raw.cache) } : {}),
      apps: isObj(raw.apps) ? (raw.apps as AutopilotState["apps"]) : base.apps,
      models: isObj(raw.models) ? (raw.models as AutopilotState["models"]) : base.models,
      stepSuccess: isObj(raw.stepSuccess) ? (raw.stepSuccess as AutopilotState["stepSuccess"]) : base.stepSuccess,
      sourceFailures: isObj(raw.sourceFailures) ? (raw.sourceFailures as AutopilotState["sourceFailures"]) : base.sourceFailures,
      desktopAttempts: isObj(raw.desktopAttempts) ? (raw.desktopAttempts as AutopilotState["desktopAttempts"]) : base.desktopAttempts,
    };
  } catch {
    return emptyState();
  }
}

/** Writes a temp file and renames it over the real one, so a crash never leaves half a file. */
export function saveState(file: string | null, state: AutopilotState): void {
  if (file === null) return;
  const tmp = file + "." + process.pid + ".tmp";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}
