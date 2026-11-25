/**
 * Desktop-app probes: install-folder signatures (Electron, WebView2, Qt, WPF, Java, game engines...), window class,
 * process command line, a live CDP check, and a UIA tree sniff through an injected driver. All read-only.
 */
import path from "node:path";
import { COOKBOOK } from "../cookbook.js";
import type { ConnectorDeps } from "../types.js";

export interface DesktopTarget {
  exePath: string;
  pid?: number;
  cmdline?: string;
  windowClass?: string;
  title?: string;
}

export interface FrameworkEvidence {
  framework: string;
  score: number;
  evidence: string[];
  note: string;
}

export interface CdpLive {
  port: number;
  browser: string;
  isElectron: boolean;
  targets: Array<{ type: string; title: string; url: string }>;
}

/** The slice of the existing DesktopDriver this layer needs; the real UiaDriver satisfies it through an adapter. */
export interface UiaSniffDriver {
  sniff(target: { pid?: number; exePath: string; title?: string }): Promise<UiaSniff | null>;
}
export interface UiaSniff {
  windowTitle: string;
  nodeCount: number;
  byType: Record<string, number>;
  editable: number;
  buttons: number;
  truncated: boolean;
}

export interface DesktopEvidence {
  frameworks: FrameworkEvidence[];
  cdpPortFromCmdline: number | null;
  cdp: CdpLive | null;
  uia: UiaSniff | null;
  /** UIA tree is poor (custom-drawn or Chromium without accessibility) */
  uiaOpaque: boolean;
  notes: string[];
}

/** Install-folder file listing, one level deep plus `resources/`, so `resources/app.asar` is matched. */
export function listInstallFiles(exePath: string, deps: ConnectorDeps): Set<string> {
  const dir = path.dirname(exePath);
  const out = new Set<string>();
  const add = (rel: string) => out.add(rel.replace(/\\/g, "/"));
  add(path.basename(exePath));
  for (const n of deps.fs.readdir(dir) ?? []) {
    add(n);
    if (/^(resources|lib|locales|runtime)$/i.test(n)) for (const c of deps.fs.readdir(path.join(dir, n)) ?? []) add(n + "/" + c);
  }
  return out;
}

export function detectFrameworks(files: Set<string>, windowClass: string | undefined): FrameworkEvidence[] {
  const lower = new Map<string, string>([...files].map((f) => [f.toLowerCase(), f]));
  const out = new Map<string, FrameworkEvidence>();
  for (const sig of COOKBOOK.desktopSignatures) {
    for (const f of sig.anyFiles) {
      if (lower.has(f.toLowerCase())) {
        const e = out.get(sig.framework) ?? { framework: sig.framework, score: 0, evidence: [], note: sig.note };
        e.score += sig.weights?.[f] ?? 1;
        e.evidence.push("file " + f);
        out.set(sig.framework, e);
      }
    }
  }
  if (windowClass !== undefined) {
    for (const w of COOKBOOK.windowClasses) {
      if (new RegExp(w.regex).test(windowClass)) {
        const e = out.get(w.framework) ?? { framework: w.framework, score: 0, evidence: [], note: "window class" };
        e.score += 2;
        e.evidence.push("window class " + windowClass);
        out.set(w.framework, e);
      }
    }
  }
  // Chromium window class + Electron files = electron; Chromium window class alone = chromium-based (browser/CEF/Electron without files).
  const el = out.get("electron");
  const ch = out.get("chromium");
  if (ch !== undefined && el !== undefined) el.score += ch.score;
  // WebView2 + resources.pak means a Chromium shell of its own, not a plain WebView2 host: prefer the higher score.
  return [...out.values()].sort((a, b) => b.score - a.score);
}

export function cdpPortFromCmdline(cmdline: string | undefined): number | null {
  const m = /--remote-debugging-port=(\d{2,5})/.exec(cmdline ?? "");
  return m?.[1] !== undefined ? Number(m[1]) : null;
}

export async function probeCdp(port: number, deps: ConnectorDeps, timeoutMs: number): Promise<CdpLive | null> {
  const r = await deps.http("GET", "http://127.0.0.1:" + port + "/json/version", timeoutMs);
  if (r === null || r.status !== 200) return null;
  let browser = "";
  let ua = "";
  try {
    const v = JSON.parse(r.body) as { Browser?: string; "User-Agent"?: string };
    browser = v.Browser ?? "";
    ua = v["User-Agent"] ?? "";
  } catch {
    return null;
  }
  const l = await deps.http("GET", "http://127.0.0.1:" + port + "/json/list", timeoutMs);
  let targets: CdpLive["targets"] = [];
  try {
    targets = (JSON.parse(l?.body ?? "[]") as Array<{ type: string; title: string; url: string }>).map((x) => ({ type: x.type, title: x.title, url: x.url }));
  } catch {
    /* none */
  }
  return { port, browser, isElectron: /electron/i.test(browser + " " + ua), targets };
}

export async function probeDesktop(target: DesktopTarget, deps: ConnectorDeps, opts: { uia?: UiaSniffDriver; cdpPorts?: number[]; timeoutMs: number }): Promise<DesktopEvidence> {
  const notes: string[] = [];
  const files = listInstallFiles(target.exePath, deps);
  if (files.size <= 1) notes.push("install folder not listable (packaged/protected app?): framework guessed from window class only");
  const frameworks = detectFrameworks(files, target.windowClass);
  const fromCmd = cdpPortFromCmdline(target.cmdline);
  let cdp: CdpLive | null = null;
  const ports = [...new Set([...(fromCmd !== null ? [fromCmd] : []), ...(opts.cdpPorts ?? [])])];
  for (const p of ports) {
    cdp = await probeCdp(p, deps, Math.min(opts.timeoutMs, 1500));
    if (cdp !== null) break;
  }
  let uia: UiaSniff | null = null;
  if (opts.uia !== undefined) {
    try {
      uia = await Promise.race([opts.uia.sniff({ pid: target.pid, exePath: target.exePath, title: target.title }), new Promise<null>((r) => setTimeout(() => r(null), opts.timeoutMs))]);
    } catch (e) {
      notes.push("uia sniff failed: " + (e as Error).message);
    }
  }
  const uiaOpaque = uia === null ? false : uia.nodeCount <= 4 || (uia.editable === 0 && uia.buttons === 0);
  if (uia !== null && uiaOpaque) notes.push("UIA tree nearly empty: custom-drawn UI, or Chromium without accessibility switched on");
  return { frameworks, cdpPortFromCmdline: fromCmd, cdp, uia, uiaOpaque, notes };
}
