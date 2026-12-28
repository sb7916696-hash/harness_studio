/**
 * Desktop apps as models: the DESKTOP transport (docs/engineering/DESKTOP_AGENTS.md).
 */
import { foundId, judgeable, loadVerdicts, type Verdicts } from "./discovered.js";
import { spawn } from "node:child_process";
import { appHistoryDir } from "../../routes/app-history.js";
import { brainChoice, brainPick } from "./brain-choice.js";
import { appsHidden, BACKGROUND_ARGS, hideStarted } from "./hidden-launch.js";
import fs from "node:fs";
import { leanDesktopEnv } from "../../agents.js";
import path from "node:path";
import { ownWindows, programKey } from "../../same-name.js";
import { APP_REGISTRY, startMenuPrograms, type DiscoveredApp } from "../../desktop-scan.js";
import { DesktopOperator } from "./operate.js";
import { DesktopManager, type DesktopAppInfo, type DesktopManagerOptions } from "./desktop-agent.js";
import type { AppControl } from "../control.js";
import type { DesktopDriver } from "./driver.js";
import { ProfileStore } from "./profiles.js";
import { UiaDriver } from "./uia-driver.js";
import { CdpDriver } from "./cdp-driver.js";
import { closeRunningCopies, closeStartedInstance, endOwnPlainStarts, freePort, forgetStarted, launchDebuggable, listProcesses, reapStaleDebuggables, recordPlainStart, setLaunchRegistry } from "./cdp-launch.js";
import { planForApp } from "./connector-bridge.js";
import { isWindowProgram } from "./program-kind.js";
import { HybridDesktopDriver } from "./hybrid-driver.js";

export { DesktopManager, desktopConnectability, desktopPrompt, GRANT_TEXT, type DesktopAppInfo, type DesktopAppView, type DesktopRunOptions, type DesktopState, type RegistryDesktop } from "./desktop-agent.js";
import type { CalibrationResult } from "./calibrate.js";
export { calibrate, converse, DesktopRunError, PROBE_PROMPT, type CalibrationResult, type Stage } from "./calibrate.js";
export { DesktopDriverError, type DesktopDriver, type DesktopWindow, type UiaNode, type WindowSnapshot } from "./driver.js";
export { inspectSnapshot, type DesktopInspection } from "./inspect.js";
export { ProfileStore, type DesktopProfile } from "./profiles.js";
export { UiaDriver } from "./uia-driver.js";
export { CdpDriver, CdpSession, parseChord } from "./cdp-driver.js";
export { HybridDesktopDriver, type DesktopWay } from "./hybrid-driver.js";
export { discoverDebugEndpoints, launchDebuggable, shutdownLaunchedDebuggables, type LaunchResult } from "./cdp-launch.js";

/** The registry seed for the framework lookup (router/desktop/knowledge.ts). */
const seedOf = (app: { id: string; desktop: { framework?: string } }) => ({ ...(app.desktop.framework !== undefined ? { framework: app.desktop.framework } : {}), source: app.id });

/**
 * A Windows "app execution alias" (a link under WindowsApps, e.g. chatgpt-desktop.exe) cannot be checked as a file, and the running
 * program has another name. The link's target is the program to start and to look for.
 */
export function resolveAlias(file: string, readLink: (f: string) => string = (f) => fs.readlinkSync(f)): string {
  try {
    const target = readLink(file);
    return /\.exe$/i.test(target) ? path.resolve(path.dirname(file), target) : file;
  } catch {
    return file;
  }
}

/**
 * Installers of the "Squirrel" kind leave a small starter next to `app-<version>` folders. The starter passes the work on and exits,
 * so a DevTools flag or a window is looked for in the wrong process: the newest version's program is the one to start.
 */
export function resolveStarter(file: string, fsx: Pick<typeof fs, "readdirSync" | "existsSync"> = fs): string {
  try {
    const dir = path.dirname(file);
    const name = path.basename(file);
    const newest = (fsx.readdirSync(dir) as string[])
      .filter((d) => /^app-\d+(\.\d+)*$/i.test(d) && fsx.existsSync(path.join(dir, d, name)))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .pop();
    return newest === undefined ? file : path.join(dir, newest, name);
  } catch {
    return file;
  }
}

/** Starts a program normally, with its accessibility tree on, for apps that cannot be driven over DevTools. */
export function startForUia(file: string, why: string, start: typeof spawn = spawn, opts: { args?: string[]; env?: Record<string, string>; onChild?: (pid: number) => void; track?: boolean } = {}): { ok: boolean; status: "launched" | "FAILED"; reason: string; pid?: number } {
  try {
    const child = start(file, ["--force-renderer-accessibility", ...(opts.args ?? [])], { detached: true, stdio: "ignore", windowsHide: false, ...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}) });
    child.on("error", () => undefined);
    child.unref();
    if (child.pid !== undefined) {
      if (opts.track === true) child.on("exit", recordPlainStart(child.pid, file));
      opts.onChild?.(child.pid);
    }
    return { ok: true, status: "launched", reason: why + "; started normally for Windows UI Automation", ...(child.pid !== undefined ? { pid: child.pid } : {}) };
  } catch (e) {
    return { ok: false, status: "FAILED", reason: why + "; it could not be started: " + (e as Error).message };
  }
}

/** An app started the ordinary way (for UI Automation) stays below the user's windows and does not take the focus. */
async function startBehind(driver: DesktopDriver, file: string, why: string, env: Record<string, string>): Promise<ReturnType<typeof startForUia>> {
  if (!appsHidden()) return startForUia(file, why, spawn, { env });
  const before = await driver.foregroundInfo().catch(() => null);
  let kept: Promise<unknown> = Promise.resolve();
  const started = startForUia(file, why, spawn, { args: BACKGROUND_ARGS, env, onChild: (pid) => void (kept = hideStarted(driver, pid, before?.hwnd, { behind: true, pollMs: 150, waitMs: 20_000 })), track: true });
  await kept;
  return started;
}

/**
 * Opens an app that is the user's own (registry `chatOnly`) the way its icon does. Nothing is remembered about it, so nothing closes it
 * later. Its windows, which can belong to a copy that was already running, go below the one the user is in.
 */
export async function openUsersApp(driver: DesktopDriver, file: string, start: typeof spawn = spawn, opts: { pollMs?: number; waitMs?: number } = {}): Promise<{ ok: boolean; status: "launched" | "FAILED"; reason: string }> {
  const before = await driver.foregroundInfo().catch(() => null);
  const started = startForUia(file, "it is used in its normal chat only", start);
  if (started.ok && appsHidden() && driver.hideWindows !== undefined) {
    const deadline = Date.now() + (opts.waitMs ?? 20_000);
    for (let seen = 0; seen < 4 && Date.now() < deadline; ) {
      await new Promise<void>((resolve) => setTimeout(resolve, opts.pollMs ?? 400));
      const pids = [...new Set((await driver.listWindows({ exe: path.basename(file) }).catch(() => [])).filter((w) => w.visible && (w.exePath === "" || ownWindows([w], file).length > 0)).map((w) => w.pid))];
      if (pids.length === 0) continue;
      seen++;
      await driver.hideWindows(pids, before?.hwnd, { behind: true }).catch(() => undefined);
    }
  }
  return { ok: started.ok, status: started.status, reason: started.reason };
}

/** How often an app kept open out of sight is looked at: whether the user has opened it, and what it has started. */
const OWN_LOOK_MS = 5_000;

/** Remembers an app the harness started, with whatever it starts beside itself (a background service), until the user takes it over. */
function keepOwn(driver: DesktopDriver, pid: number, exePath: string): void {
  recordPlainStart(pid, exePath);
  if (driver.startedPrograms === undefined || looking.has(pid)) return;
  const timer = setInterval(() => void look(), OWN_LOOK_MS);
  timer.unref();
  setTimeout(() => void look(), 1_000).unref();
  looking.set(pid, timer);
  const look = async () => {
    const s = await driver.startedPrograms!(pid).catch(() => null);
    if (s === null) return;
    if (s.taken) {
      for (const p of [pid, ...s.programs.map((x) => x.pid)]) forgetStarted(p);
      stopLooking(pid);
    } else for (const p of s.programs) recordPlainStart(p.pid, p.name);
  };
}
const looking = new Map<number, NodeJS.Timeout>();
function stopLooking(pid: number): void {
  clearInterval(looking.get(pid));
  looking.delete(pid);
}

/** Closes an app the harness started, and the services it left running; one the user has opened meanwhile stays as it is. */
async function closeOwn(driver: DesktopDriver, pid: number): Promise<void> {
  stopLooking(pid);
  const s = (await driver.startedPrograms?.(pid).catch(() => null)) ?? null;
  if (s?.taken === true) {
    for (const p of [pid, ...s.programs.map((x) => x.pid)]) forgetStarted(p);
    return;
  }
  closeStartedInstance(pid, { rest: s?.programs ?? [] });
}

const isFolder = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The registry's desktop-capable apps joined with what the last scan found (nothing is driven to find out). */
export function desktopAppsFrom(scan: () => DiscoveredApp[], verdicts: () => Verdicts = () => ({})): () => DesktopAppInfo[] {
  return () => {
    const found = scan();
    // Programs the registry does not know that the local model judged to be AI chat apps (discovered.ts), plus the
    // ones the user pointed at with "Add app by path": both are off until switched on.
    const judged = verdicts();
    const discovered: DesktopAppInfo[] = judgeable(found).filter((a) => isWindowProgram(a.path!)).filter((a) => a.alike !== undefined || judged[a.path!.toLowerCase()]?.aiChat === true || a.sources.includes("added by you")).map((a) => {
      const program = resolveStarter(resolveAlias(a.path!));
      return { id: foundId(a.id), name: a.name, exe: path.basename(program), installed: true, running: a.running, desktop: { capabilities: { files: false } }, path: program };
    });
    const known = APP_REGISTRY.filter((a) => a.desktop !== undefined).map((a): DesktopAppInfo => {
      // A product with a command line too is found twice under one id: the window's program is the one to start and drive.
      const hits = found.filter((f) => f.id === a.id);
      // Never its command-line tool or its installer: started as an app, those open a terminal or change the computer.
      const isExe = (f: DiscoveredApp) => f.path != null && /\.exe$/i.test(f.path) && isWindowProgram(f.path);
      const hit = hits.find((f) => f.kind !== "cli" && isExe(f)) ?? hits.find(isExe) ?? hits[0];
      const program = hit !== undefined && isExe(hit) ? resolveStarter(resolveAlias(hit.path!)) : null;
      const exe = a.desktop!.exe ?? (program !== null ? path.basename(program) : null);
      // On Windows a folder with the app's name but without its program is a leftover, not the app.
      const leftover = process.platform === "win32" && program === null && hit?.path != null && path.isAbsolute(hit.path) && isFolder(hit.path) && !hits.some((f) => f.running);
      const installed = found.length === 0 ? null : hit !== undefined && !leftover && hit.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED";
      // The name it is installed under, unless only its command line was found.
      const name = hit !== undefined && hit.kind !== "cli" ? hit.name : a.name;
      return { id: a.id, name, exe, installed, running: hits.some((f) => f.running), desktop: a.desktop!, path: program };
    });
    // One program is one app: a Store app's command (chatgpt.exe) can match by name what its package already matched exactly.
    const exactness = (a: DesktopAppInfo): number => Math.max(0, ...APP_REGISTRY.find((r) => r.id === a.id)!.match.map((m) => (a.path!.toLowerCase().includes(m) ? m.length : 0)));
    const single = known.map((a) => (a.path != null && known.some((b) => b !== a && b.path != null && programKey(b.path) === programKey(a.path!) && exactness(b) > exactness(a)) ? { ...a, installed: false, running: false, path: null } : a));
    return [...single, ...discovered];
  };
}

let current: DesktopManager | null = null;
let scanSource: () => DiscoveredApp[] = () => [];

/** Where the manager reads what the system scan found (routes/router.ts sets it). */
export function setDesktopScanSource(fn: () => DiscoveredApp[]): void {
  scanSource = fn;
}

/** The manager the server built (context.ts). The router's controls (router/controls.ts) reach desktop apps through it. */
export function setDesktopManager(manager: DesktopManager | null): void {
  current = manager;
}

export function desktopManager(): DesktopManager | null {
  return current;
}

/** Programs seen to end when started with a developer port: restarting them again would only close the user's work. */
const refusesPort = new Set<string>();
/** The same, kept between runs, so an app is found out once and not at every start. An updated program is tried again. */
const NO_PORT_FILE = "desktop-no-port.json";
const versionOf = (file: string): string => {
  try {
    const s = fs.statSync(file);
    return s.size + ":" + Math.round(s.mtimeMs);
  } catch {
    return "";
  }
};
function loadRefusesPort(dataDir: string): void {
  try {
    const known = JSON.parse(fs.readFileSync(path.join(dataDir, NO_PORT_FILE), "utf8")) as Record<string, unknown>;
    for (const [file, version] of Object.entries(known)) if (version !== "" && version === versionOf(file)) refusesPort.add(file);
  } catch { /* none yet */ }
}
function rememberRefusesPort(dataDir: string | null, file: string): void {
  refusesPort.add(file);
  if (dataDir === null) return;
  try {
    fs.writeFileSync(path.join(dataDir, NO_PORT_FILE), JSON.stringify(Object.fromEntries([...refusesPort].map((f) => [f, versionOf(f)])), null, 2));
  } catch { /* found out again next time */ }
}

/** How long an app opened for a prompt stays open, out of sight, after its last answer. */
const KEEP_WARM_MS = 10 * 60_000;
/** How long a started app gets to open its developer port. One that shows a window without a port is given up on sooner (hasWindow). */
const START_WAIT_MS = 60_000;

/** Where the local model's verdicts on unknown programs are kept, in the data folder. */
export const VERDICTS_FILE = "app-judgments.json";

export interface DesktopWiring {
  dataDir: string | null;
  grants: DesktopManagerOptions["grants"];
  scan?: () => DiscoveredApp[];
  driver?: DesktopDriver;
  timing?: DesktopManagerOptions["timing"];
  onDemand?: DesktopManagerOptions["onDemand"];
}

/**
 * Builds the manager. Creating it starts nothing: the PowerShell driver starts on its first call and the DevTools driver connects only
 * to a program that already carries a debugging port. The default driver is the ease ranking for windows: DevTools first, UI Automation second.
 */
export function createDesktopManager(w: DesktopWiring): DesktopManager {
  const cdp = new CdpDriver();
  const driver = w.driver ?? new HybridDesktopDriver(new UiaDriver(), cdp);
  const appList = desktopAppsFrom(w.scan ?? (() => scanSource()), () => loadVerdicts(w.dataDir === null ? null : path.join(w.dataDir, VERDICTS_FILE)));
  // A program that is already running and never relaunched has no plan from the launcher: compute it at first use from the install folder
  // (read-only, no driver call, so no recursion into window listing) and keep it as that program's order.
  if (w.driver === undefined && driver instanceof HybridDesktopDriver) {
    driver.usePlanner(async (exe) => {
      const app = appList().find((a) => a.path != null && path.basename(a.path).toLowerCase() === path.basename(exe).toLowerCase());
      if (app === undefined || app.path == null) return null;
      return (await planForApp({ exePath: app.path }, { timeoutMs: 1500, seed: seedOf(app) })).plan;
    });
  }
  // Debuggable instances an earlier run started and could not end are ended now (only recorded ones, after path and port are checked).
  if (w.driver === undefined && w.dataDir !== null) {
    setLaunchRegistry(path.join(w.dataDir, "cdp-launched.json"));
    loadRefusesPort(w.dataDir);
    void reapStaleDebuggables().catch(() => undefined);
  }
  return new DesktopManager({
    driver,
    ...(w.driver === undefined ? { launcher: async (app) => {
      if (app.path == null) return { ok: false, status: "NO_PATH", reason: "the program's path is unknown; scan the system first" };
      if (!fs.existsSync(app.path)) return { ok: false, status: "NO_PATH", reason: "its program is no longer at " + app.path + " (moved or removed); scan the system again" };
      // The user's own app (a chat among other work): opened as its icon does, below the other windows, and never closed, restarted or
      // given a debugging port. One that is already running only shows its window again.
      if (app.desktop.chatOnly !== undefined) {
        return openUsersApp(driver, app.path);
      }
      const lean = leanDesktopEnv(APP_REGISTRY.find((a) => a.id === app.id)?.cli);
      // What the install folder says decides how a debuggable instance is started (flag for Electron/Chromium, the environment variable for a pure WebView2 host),
      // and an app whose folder shows a non-Chromium framework is not relaunched at all: a DevTools port would never open.
      const planned = await planForApp({ exePath: app.path }, { timeoutMs: 1500, relaunchPort: await freePort(), seed: seedOf(app) }).catch(() => null);
      // The plan's order of ways is what the hybrid driver asks first for this program from now on.
      if (planned !== null && driver instanceof HybridDesktopDriver) driver.useOrderFromPlan(app.exe ?? app.path, planned.plan);
      if (planned !== null) {
        const fws = planned.evidence.frameworks.map((f) => f.framework);
        if (fws.length > 0 && !fws.some((f) => f === "electron" || f === "chromium" || f === "webview2")) {
          if (app.running) return { ok: false, status: "NOT_DEBUGGABLE", reason: "its install folder shows " + fws.join(", ") + ", not Electron, Chromium or WebView2, so a DevTools port would not open; UI Automation is the way" };
          return startBehind(driver, app.path, "its install folder shows " + fws.join(", ") + ", not a Chromium app", lean);
        }
      }
      const wv = planned?.plan.ways.find((w) => w.mechanism === "webview2-cdp" && w.ready === "needs-relaunch");
      const hasFlagWay = planned?.plan.ways.some((w) => w.mechanism === "electron-cdp") === true;
      const planEnv = wv !== undefined && !hasFlagWay ? (wv.data["env"] as Record<string, string> | undefined) : undefined;
      const wvPort = wv !== undefined && !hasFlagWay ? (wv.data["port"] as number | undefined) : undefined;
      // The plan's WebView2 variable allows every web origin; only the port's own loopback origin is passed on.
      const env = planEnv === undefined ? undefined : Object.fromEntries(Object.entries(planEnv).map(([k, v]) => [k, v.replace(/--remote-allow-origins=\*/g, "--remote-allow-origins=http://127.0.0.1:" + wvPort)]));
      const exeName = app.exe ?? app.path;
      const twin = appList().some((a) => a.id !== app.id && a.path != null && path.basename(a.path).toLowerCase() === path.basename(app.path!).toLowerCase());
      const windowsOf = () => driver.listWindows({ exe: path.basename(app.path!), ...(twin ? { path: app.path! } : {}) }).catch(() => []);
      // Seen before to ignore the flag or to end with it: started the ordinary way at once.
      if (!app.running && refusesPort.has(app.path)) return startBehind(driver, app.path, "it takes no DevTools port", lean);
      // Out of sight: an app opened for a prompt never appears in front of the user. A copy the user already has open is untouched.
      const hidden = appsHidden();
      const front = hidden ? await driver.foregroundInfo().catch(() => null) : null;
      // A copy the harness itself started the ordinary way, whose window cannot be read, makes room for one with the port.
      let running = app.running;
      if (running && (await endOwnPlainStarts(app.path)).length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        running = (await listProcesses()).some((p) => p.path?.toLowerCase() === app.path!.toLowerCase());
      }
      // The user lets the harness restart apps: the running copy is closed, so that this start gets the port.
      if (running && w.grants.restart?.() === true && !refusesPort.has(app.path)) running = !(await closeRunningCopies(app.path));
      // Hiding starts with the process, so its window barely shows while it loads.
      let early: Promise<unknown> = Promise.resolve();
      const r = await launchDebuggable({ extraEnv: lean, hasWindow: async () => (await windowsOf()).length > 0, ...(hidden ? { onChild: (pid: number) => void (early = hideStarted(driver, pid, front?.hwnd, { pollMs: 150, waitMs: 20_000 })) } : {}), exePath: app.path, alreadyRunning: running, waitMs: START_WAIT_MS, onExit: (port) => cdp.forget(exeName, port), ...(hidden && env === undefined ? { args: BACKGROUND_ARGS } : {}), ...(env !== undefined ? { env, noFlag: true, ...(wvPort !== undefined ? { port: wvPort } : {}) } : {}) });
      // Its window is there, only without the port: it is used as it stands, and never waited for like this again.
      if (r.status === "IGNORES_FLAG") {
        rememberRefusesPort(w.dataDir, app.path);
        if (hidden && r.pid !== undefined && driver.veilWindows === undefined && driver.hideWindows !== undefined) await driver.hideWindows([r.pid], front?.hwnd, { behind: true }).catch(() => undefined);
        return { ok: true, status: "launched", reason: r.reason, ...(r.pid !== undefined ? { pid: r.pid } : {}) };
      }
      if (r.ok && r.port !== undefined) cdp.remember(app.exe ?? app.path, { port: r.port, pid: r.pid ?? 0, exe: app.path });
      await early;
      if (r.ok && hidden && r.pid !== undefined && driver.veilWindows === undefined) await hideStarted(driver, r.pid, front?.hwnd, { waitMs: 3000 });
      // It ignores the DevTools flag: started the ordinary way, shown, and driven through Windows UI Automation.
      // "Running" can also mean only a background helper, or a copy in the tray: with no window to drive, starting it again does what
      // clicking its icon does (nothing the user has open is closed or restarted).
      // It ended although no other copy was running: it does not take the port, so it is not closed for that again.
      if (!r.ok && r.status === "NOT_DEBUGGABLE" && !running) rememberRefusesPort(w.dataDir, app.path);
      // A start that is only slow stays as it is: a second copy beside it would take its place without the port.
      if (!r.ok && r.status === "NOT_DEBUGGABLE" && (!running || (await windowsOf()).length === 0)) return startBehind(driver, app.path, r.reason, lean);
      return r;
    } } : {}),
    // HARNESS_DESKTOP_PROFILES: one profile file shared by runs that use a throwaway data dir (scripts), so Harness-Studio's chat is found again.
    profiles: new ProfileStore((w.driver === undefined ? process.env.HARNESS_DESKTOP_PROFILES : undefined) || (w.dataDir === null ? null : path.join(w.dataDir, "desktop-profiles.json"))),
    grants: w.grants,
    apps: appList,
    ...(w.timing !== undefined ? { timing: w.timing } : {}),
    ...(w.onDemand !== undefined ? { onDemand: w.onDemand } : {}),
    // Only the real driver: a test's own driver gets no brain and no folder.
    ...(w.driver === undefined ? { keepWarmMs: KEEP_WARM_MS } : {}),
    ...(w.driver === undefined ? { assist: { folder: (appId: string) => appHistoryDir({ appId }), choose: (goal: string, options: string[]) => brainChoice(goal, options), pick: brainPick }, closeStarted: (pid: number) => void closeOwn(driver, pid), ownPid: (pid: number, exePath: string) => keepOwn(driver, pid, exePath) } : {}),
  });
}

/** The operator over this server's desktop manager, with the programs of the Start Menu. */
export function createDesktopOperator(manager: DesktopManager): DesktopOperator {
  let programs: Promise<Array<{ name: string; file: string }>> | null = null;
  return new DesktopOperator(manager, {
    programs: () => (programs ??= startMenuPrograms().catch(() => { programs = null; return []; })),
    start: async (file) => { const r = await startBehind(manager.driver, file, "opened for an agent", {}); return { ok: r.ok, reason: r.reason }; },
  });
}

/** The control surface of one desktop app, or null when no desktop manager exists or the app is not a desktop app. */
export function desktopControlFor(appId: string): AppControl | null {
  const m = current;
  if (m === null || m.app(appId) === undefined) return null;
  return makeControl(m, appId);
}

/** The desktop members of a product (registry entries whose `cli` link is `cliId`) as ways for the ease ranking; nothing is driven. */
export function desktopWaysFor(cliId: string): Array<{ id: string; present: boolean; connected: boolean | null; way: "electron-cdp" | "uia"; note?: string }> {
  const m = current;
  if (m === null) return [];
  return m.view().filter((v) => m.app(v.id)?.desktop !== undefined && APP_REGISTRY.find((a) => a.id === v.id)?.cli === cliId).map((v) => {
    const failed = v.state === "failed" || v.state === "not-inspectable";
    return { id: v.id, present: v.installed !== false && v.allowed, connected: v.state === "ready" || v.state === "running" ? true : failed ? false : null, way: v.way?.way ?? "uia", ...(failed ? { note: v.statusText } : {}) };
  });
}

// Filled in by desktop-control.ts (imported lazily to keep this module free of cycles).
import { makeControl } from "./desktop-control.js";

/** What the autopilot (and the routes) call. Nothing here runs by itself: connect() is an explicit calibration + probe and refuses an app that is not allowed. */
export const desktopService = {
  list(): Array<{ id: string; name: string; installed: boolean | null; running: boolean; allowed: boolean; calibrated: boolean; status: string }> {
    const m = current;
    if (m === null) return [];
    return m.view().map((a) => ({ id: a.id, name: a.name, installed: a.installed, running: a.running, allowed: a.allowed, calibrated: a.profile !== null, status: a.state }));
  },
  async connect(appId: string, opts: { signal?: AbortSignal } = {}): Promise<CalibrationResult> {
    const m = current;
    if (m === null) throw new Error("desktop apps are not available");
    if (m.app(appId) === undefined) return { ok: false, status: "failed", reason: "not a desktop app Harness-Studio knows: " + appId, stages: [], at: Date.now() };
    if (!m.allowed(appId)) return { ok: false, status: "failed", reason: "switched off by you: desktop control is off, or this app was switched off", stages: [], at: Date.now() };
    return m.connect(appId, opts);
  },
  /**
   * Connects the apps the user already has open, allowed and never calibrated, one at a time, in the background.
   * Nothing is launched and no window is brought forward: an app that is already running can just be used. A
   * closed app is still opened only when a prompt picks it (openableApps), so start-up stays quiet. Each app gets
   * a hard time limit, and the whole pass a budget, so a window that will not answer cannot stall the server.
   */
  async connectRunning(opts: { signal?: AbortSignal; budgetMs?: number; perAppMs?: number; onNote?: (line: string) => void } = {}): Promise<Array<{ id: string; name: string; ok: boolean; note: string }>> {
    const m = current;
    if (m === null) return [];
    return m.connectRunning(opts);
  },
};
