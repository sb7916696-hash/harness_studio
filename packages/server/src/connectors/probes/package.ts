/** Installed-package metadata (npm shim -> package.json, pip console script -> dist-info, AppX manifest). Read-only fs. */
import path from "node:path";
import type { ConnectorDeps, ResolvedTarget } from "../types.js";

export interface PackageInfo {
  source: "npm" | "pip" | "appx" | "none";
  name: string | null;
  version: string | null;
  description: string | null;
  keywords: string[];
  bins: string[];
}

const NONE: PackageInfo = { source: "none", name: null, version: null, description: null, keywords: [], bins: [] };

export function probePackage(t: ResolvedTarget, deps: ConnectorDeps): PackageInfo {
  if (t.resolved === null) return NONE;
  const dir = path.dirname(t.resolved);
  // npm: the shim names node_modules/<pkg>/... ; read that package.json
  const shim = deps.fs.readFile(t.resolved);
  const m = shim === null ? null : /node_modules[\\/]((?:@[\w.-]+[\\/])?[\w.-]+)[\\/]/.exec(shim);
  if (m?.[1] !== undefined) {
    const pj = deps.fs.readFile(path.join(dir, "node_modules", ...m[1].split(/[\\/]/), "package.json"));
    if (pj !== null) {
      try {
        const j = JSON.parse(pj) as { name?: string; version?: string; description?: string; keywords?: string[]; bin?: string | Record<string, string> };
        return { source: "npm", name: j.name ?? m[1], version: j.version ?? null, description: j.description ?? null, keywords: j.keywords ?? [], bins: typeof j.bin === "object" ? Object.keys(j.bin) : [] };
      } catch {
        /* ignore */
      }
    }
  }
  // pip: Scripts/<x>.exe next to ../Lib/site-packages/*.dist-info with an entry_points.txt naming it
  const sp = path.join(dir, "..", "Lib", "site-packages");
  const entries = deps.fs.readdir(sp);
  if (entries !== null) {
    const base = path.basename(t.resolved).replace(/\.(exe|cmd|bat)$/i, "");
    for (const e of entries.filter((x) => x.endsWith(".dist-info"))) {
      const ep = deps.fs.readFile(path.join(sp, e, "entry_points.txt"));
      if (ep !== null && new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*=", "m").test(ep)) {
        const meta = deps.fs.readFile(path.join(sp, e, "METADATA")) ?? "";
        const nm = /^Name:\s*(.+)$/m.exec(meta)?.[1]?.trim() ?? e.replace(/-[\d.]+\.dist-info$/, "");
        return { source: "pip", name: nm, version: /^Version:\s*(.+)$/m.exec(meta)?.[1]?.trim() ?? null, description: /^Summary:\s*(.+)$/m.exec(meta)?.[1]?.trim() ?? null, keywords: [], bins: [base] };
      }
    }
  }
  const appx = deps.fs.readFile(path.join(dir, "AppxManifest.xml"));
  if (appx !== null) {
    return { source: "appx", name: /<Identity[^>]*\sName="([^"]+)"/.exec(appx)?.[1] ?? null, version: /<Identity[^>]*\sVersion="([^"]+)"/.exec(appx)?.[1] ?? null, description: /<DisplayName>([^<]+)</.exec(appx)?.[1] ?? null, keywords: [], bins: [] };
  }
  return NONE;
}
