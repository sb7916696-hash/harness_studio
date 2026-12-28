/**
 * Finding and starting Chromium/Electron apps that can be driven over the Chrome DevTools Protocol (cdp-driver.ts).
 *
 *  - DISCOVERY is read-only: the process list is read once and a program's command line says `--remote-debugging-port=N` when it was
 *    started debuggable (by the user, or by `launchDebuggable` below). Nothing is contacted but 127.0.0.1:N.
 *  - LAUNCH starts ANOTHER instance with the flag. It never kills, signals or touches the user's running copy. Many Electron apps hold a
 *    single-instance lock: the second instance then hands over to the first and exits, and the port never opens. That is reported
 *    honestly (NOT_DEBUGGABLE) with what the user can do; it is not worked around by killing anything.
 *  - The instances LAUNCH did start are recorded and ended (with their child processes) when the server exits, or at the next start if
 *    it could not: their DevTools port is unauthenticated, so it must not outlive Harness-Studio.
 *  - Callers (DesktopManager) only reach this for an app that desktop control allows and after the host/terminal/browser refusals.
 *
 * Sources for the flags and caveats are in docs/engineering/live/desktop-connections.md.
 */
import { execFile, execFileSync, spawn, type SpawnOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  /** The program's full path and start time (ms since 1970), where the system says (Windows). */
  path?: string;
  startedAt?: number;
}

const PORT_FLAG = /--remote-debugging-port=(\d{2,5})\b/;
const base = (exe: string) => exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();

let procCache: { at: number; list: Promise<ProcInfo[]> } | null = null;

/** The process list (cached for two seconds). Windows: CIM; elsewhere: ps. Empty when it cannot be read. */
export function listProcesses(): Promise<ProcInfo[]> {
  if (procCache !== null && Date.now() - procCache.at < 2000) return procCache.list;
  const list = new Promise<ProcInfo[]>((resolve) => {
    if (process.platform === "win32") {
      const root = process.env.SystemRoot ?? "C:\\Windows";
      const ps = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      execFile(fs.existsSync(ps) ? ps : "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath,@{n='StartedMs';e={if ($_.CreationDate) {([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}}} | ConvertTo-Json -Compress"], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 }, (err, out) => {
        if (err !== null) return resolve([]);
        try {
          const raw = JSON.parse(out) as unknown;
          const rows = (Array.isArray(raw) ? raw : [raw]) as Array<{ ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null; ExecutablePath?: string | null; StartedMs?: number | null }>;
          resolve(rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name ?? "", cmd: r.CommandLine ?? "", ...(typeof r.ExecutablePath === "string" ? { path: r.ExecutablePath } : {}), ...(typeof r.StartedMs === "number" ? { startedAt: r.StartedMs } : {}) })));
        } catch { resolve([]); }
      });
    } else {
      execFile("ps", ["-eo", "pid=,ppid=,comm=,args="], { maxBuffer: 32 * 1024 * 1024, timeout: 10_000 }, (err, out) => {
        if (err !== null) return resolve([]);
        resolve(out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!, cmd: m[4] ?? "" })));
      });
    }
  });
  procCache = { at: Date.now(), list };
  return list;
}

/** The chain from `pid` up to the root, pid first. */
export async function processChain(pid: number): Promise<Array<{ pid: number; exe: string }>> {
  const all = new Map((await listProcesses()).map((p) => [p.pid, p]));
  const out: Array<{ pid: number; exe: string }> = [];
  const seen = new Set<number>();
  let cur = all.get(pid);
  while (cur !== undefined && !seen.has(cur.pid)) {
    seen.add(cur.pid);
    out.push({ pid: cur.pid, exe: cur.name });
    cur = all.get(cur.ppid);
  }
  return out;
}

export interface DebugEndpoint {
  port: number;
  /** The process that carries the flag (the app's main process). */
  pid: number;
  exe: string;
}

/** Debug ports of the running programs named `exe` (or whose pid is in `pids`), read from their command lines. Never connects. */
export async function discoverDebugEndpoints(target: { exe?: string; pids?: number[] }): Promise<DebugEndpoint[]> {
  const want = target.exe !== undefined ? base(target.exe) : null;
  const pids = new Set(target.pids ?? []);
  const out: DebugEndpoint[] = [];
  for (const p of await listProcesses()) {
    if (want !== null ? base(p.name) !== want : !pids.has(p.pid)) continue;
    const m = PORT_FLAG.exec(p.cmd);
    if (m === null) continue;
    // Helper processes (--type=renderer ...) repeat the flag in some builds; only the main process counts.
    if (/--type=/.test(p.cmd)) continue;
    out.push({ port: Number(m[1]), pid: p.pid, exe: p.path ?? p.name });
  }
  return out;
}

const PORT_MIN = 20_000;
const PORT_MAX = 60_000;

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/**
 * A random unused loopback port for a DevTools endpoint: unpredictable (the system's own "next free port" can be guessed and taken
 * between this check and the program opening it), with another draw when one is in use.
 */
export async function freePort(pick: () => number = () => crypto.randomInt(PORT_MIN, PORT_MAX), free: (port: number) => Promise<boolean> = bindable): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = pick();
    if (await free(port)) return port;
  }
  throw new Error("no free port was found for a DevTools endpoint");
}

// ---------- the instances this module started ----------

export interface LaunchedRecord {
  pid: number;
  exePath: string;
  port: number;
  /** The port was opened by the command-line flag (false: through the environment, so the command line does not name it). */
  flag: boolean;
  startedAt: number;
  /** The Harness-Studio process that started it. */
  owner: number;
}

/** What a test replaces so that no real process is looked at or ended. */
export interface ReapDeps {
  kill?: (pid: number) => void;
  processes?: () => Promise<ProcInfo[]>;
  alive?: (pid: number) => boolean;
}

/** Started by this process and not seen to exit. */
const mine = new Map<number, LaunchedRecord>();
let registryFile: string | null = null;
let exitHooked = false;

function readRegistry(): LaunchedRecord[] {
  if (registryFile === null) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(registryFile, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return (raw as LaunchedRecord[]).filter((r) => Number.isInteger(r?.pid) && r.pid > 4 && typeof r.exePath === "string" && Number.isInteger(r.port) && Number.isInteger(r.startedAt) && Number.isInteger(r.owner));
  } catch { return []; }
}

function writeRegistry(records: LaunchedRecord[]): void {
  if (registryFile === null) return;
  try {
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    fs.writeFileSync(registryFile, JSON.stringify(records) + "\n", { mode: 0o600 });
  } catch { /* the in-memory list still ends them at exit */ }
}

function record(r: LaunchedRecord): void {
  mine.set(r.pid, r);
  writeRegistry([...readRegistry().filter((x) => x.pid !== r.pid), r]);
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", () => { shutdownLaunchedDebuggables(); });
  }
}

function drop(pid: number): void {
  mine.delete(pid);
  writeRegistry(readRegistry().filter((x) => x.pid !== pid));
}

/**
 * An app started the ordinary way, without a port: remembered like the others, so that one kept open out of sight never outlives the
 * harness. The returned function forgets it (it has ended).
 */
export function recordPlainStart(pid: number, exePath: string): () => void {
  if (!mine.has(pid)) record({ pid, exePath, port: 0, flag: false, startedAt: Date.now(), owner: process.pid });
  return () => drop(pid);
}

/** The user has opened it themselves: from now on it is theirs, and nothing here ends it. */
export function forgetStarted(pid: number): void {
  drop(pid);
}

/** Where the started instances are kept between runs (<data dir>/cdp-launched.json); null keeps them in memory only. */
export function setLaunchRegistry(file: string | null): void {
  registryFile = file;
}

/** The instances started by this process that are still running. */
export function launchedDebuggables(): LaunchedRecord[] {
  return [...mine.values()];
}

/** Ends a process and its children. With `image` only while that number still belongs to that program. */
function killTree(pid: number, image?: string): void {
  if (process.platform === "win32") {
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), [...(image !== undefined && image !== "" ? ["/FI", "IMAGENAME eq " + image] : []), "/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
    return;
  }
  // Started detached, so it leads its own process group.
  try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); }
}

/** Ends exactly the instances this process started that have not exited. Synchronous, so it also works from the exit handler. */
export function shutdownLaunchedDebuggables(deps: ReapDeps = {}): number[] {
  const ended: number[] = [];
  for (const [pid, r] of [...mine]) {
    try { if (deps.kill !== undefined) deps.kill(pid); else killTree(pid, path.basename(r.exePath)); ended.push(pid); } catch { /* already gone */ }
    drop(pid);
  }
  return ended;
}

const samePath = (a: string, b: string) => (process.platform === "win32" ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** Whether the running process is the recorded instance, not another program (or the user's own copy) that got the same pid. */
export function isRecordedInstance(r: LaunchedRecord, p: ProcInfo): boolean {
  if (p.pid !== r.pid) return false;
  if (p.path !== undefined ? !samePath(p.path, r.exePath) : base(p.name) !== base(r.exePath) || !p.cmd.includes(r.exePath)) return false;
  if (p.startedAt !== undefined && Math.abs(p.startedAt - r.startedAt) > 60_000) return false;
  if (r.flag) return PORT_FLAG.exec(p.cmd)?.[1] === String(r.port);
  // Opened through the environment: only the start time tells it apart from the user's own copy.
  return p.startedAt !== undefined;
}

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** At start: ends instances an earlier run left behind (it was killed before it could). Another running server's are left to it. */
export async function reapStaleDebuggables(deps: ReapDeps = {}): Promise<number[]> {
  const stale = readRegistry().filter((r) => !mine.has(r.pid) && (r.owner === process.pid || !(deps.alive ?? isAlive)(r.owner)));
  if (stale.length === 0) return [];
  const running = await (deps.processes ?? listProcesses)();
  // An unreadable process list proves nothing: the records are kept for the next start.
  if (running.length === 0) return [];
  const ended: number[] = [];
  for (const r of stale) {
    if (running.some((p) => isRecordedInstance(r, p))) {
      try { (deps.kill ?? killTree)(r.pid); ended.push(r.pid); } catch { continue; }
    }
    drop(r.pid);
  }
  return ended;
}

/**
 * Ends copies of a program that THIS process started without a DevTools port (the ordinary start used when a first start with the
 * port did not answer), so that it can be started with the port again. A copy anyone else started is never touched.
 */
export async function endOwnPlainStarts(exePath: string, deps: ReapDeps = {}): Promise<number[]> {
  const running = await (deps.processes ?? listProcesses)();
  const own = running.filter((p) => p.ppid === process.pid && p.path !== undefined && samePath(p.path, exePath) && !PORT_FLAG.test(p.cmd) && !/--type=/.test(p.cmd));
  const ended: number[] = [];
  for (const p of own) {
    try { (deps.kill ?? killTree)(p.pid); ended.push(p.pid); } catch { /* already gone */ }
  }
  if (ended.length > 0) procCache = null;
  return ended;
}

/** How long a program that was asked to close gets before it is ended. */
const CLOSE_MS = 10_000;

/** Asks a program to close, as its window's own close button would. */
function askToClose(pid: number): void {
  if (process.platform === "win32") execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  else process.kill(pid, "SIGTERM");
}

/**
 * Closes every running copy of a program, for a user who lets the harness restart apps to connect them: asked first (so it can save),
 * ended if it stays. True when none is left.
 */
export async function closeRunningCopies(exePath: string, deps: ReapDeps & { ask?: (pid: number) => void; waitMs?: number } = {}): Promise<boolean> {
  const copies = async () => {
    procCache = null;
    return (await (deps.processes ?? listProcesses)()).filter((p) => p.path !== undefined && samePath(p.path, exePath) && !/--type=/.test(p.cmd));
  };
  let left = await copies();
  for (const p of left) {
    try { (deps.ask ?? askToClose)(p.pid); } catch { /* no window to ask: ended below */ }
  }
  const until = Date.now() + (deps.waitMs ?? CLOSE_MS);
  while (left.length > 0 && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    left = await copies();
  }
  for (const p of left) {
    try { (deps.kill ?? killTree)(p.pid); } catch { /* already gone */ }
  }
  if (left.length > 0) await new Promise((r) => setTimeout(r, 800));
  return (await copies()).length === 0;
}

/**
 * Closes an instance the harness started for one prompt, once its answer is in: asked first (its own close button would do the same,
 * so it can save), ended if it stays. Nothing is waited for, so the next app can be opened at once. Only an instance the harness
 * started is ever passed here; a copy the user had open is never touched.
 */
export function closeStartedInstance(pid: number, deps: ReapDeps & { ask?: (pid: number) => void; waitMs?: number; rest?: Array<{ pid: number; name: string }> } = {}): void {
  if (pid <= 0) return;
  // What the app started beside itself (a service that outlives its window) goes with it.
  const rest = deps.rest ?? [];
  for (const p of rest) recordPlainStart(p.pid, p.name);
  try {
    (deps.ask ?? askToClose)(pid);
  } catch { /* no window to ask: ended below */ }
  // Forgotten only once it is gone: when the harness itself stops before that, its exit handler still ends it.
  const timer = setTimeout(() => {
    if ((deps.alive ?? isAlive)(pid)) {
      try {
        (deps.kill ?? killTree)(pid);
      } catch { /* already gone */ }
    }
    drop(pid);
    for (const p of rest) {
      try {
        if (!(deps.alive ?? isAlive)(p.pid)) continue;
        if (deps.kill !== undefined) deps.kill(p.pid); else killTree(p.pid, p.name);
      } catch { /* already gone */ } finally { drop(p.pid); }
    }
  }, deps.waitMs ?? CLOSE_MS);
  timer.unref?.();
}

/** Why arguments or environment values must not be used: they would open the DevTools port to other machines or to any web page. */
export function unsafeDebugArgument(values: string[]): string | null {
  for (const v of values) {
    if (/--remote-debugging-address/i.test(v)) return "--remote-debugging-address would open the DevTools port to other machines";
    if (/--remote-allow-origins(=|\s+)["']?[^\s"']*\*/i.test(v)) return "--remote-allow-origins with a wildcard would let any web page control the app";
  }
  return null;
}

export interface LaunchResult {
  ok: boolean;
  /** attached: it was already debuggable; launched: a new instance with the flag answered; the others say why not. */
  status: "attached" | "launched" | "NOT_DEBUGGABLE" | "IGNORES_FLAG" | "NO_PATH" | "FAILED";
  port?: number;
  pid?: number;
  reason: string;
}

const EXIT_GRACE_MS = 30_000;
const QUIT_GRACE_MS = 6_000;

/** Whether a DevTools endpoint answers on the port. */
export async function endpointAnswers(port: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}

/** What launchDebuggable needs of the process it starts. */
export interface LaunchedChild {
  pid?: number | undefined;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  unref(): void;
}

export interface LaunchOptions {
  /** The program to start (a path). */
  exePath: string;
  /** Extra arguments after the debugging flag (a test's throwaway --user-data-dir, --app=URL...). */
  args?: string[];
  /** The port to use; default a free one. */
  port?: number;
  /** How long to wait for the port to answer. */
  waitMs?: number;
  /** Whether the program is already running (then a second instance is the only thing that can be tried). */
  alreadyRunning?: boolean;
  /** Extra environment for the new instance (the WebView2 route: WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=N). */
  env?: Record<string, string>;
  /** Environment that has nothing to do with the port (the app's own tool servers switched off for this start). */
  extraEnv?: Record<string, string>;
  /** Do not add `--remote-debugging-port` to the command line (the port is opened through `env` instead). */
  noFlag?: boolean;
  /** Enable accessibility tree in Chromium renderers from start. */
  accessibility?: boolean;
  /** Called with the child so a test can clean up exactly it. */
  onChild?: (pid: number) => void;
  /**
   * Whether the started program shows a window by now. Chromium opens its port before its window, so a window without a port means the
   * program ignores the flag: that is said after a few seconds instead of after the whole wait.
   */
  hasWindow?: () => Promise<boolean>;
  /** How long a program with a window still gets to open its port. */
  windowGraceMs?: number;
  /** Called when the started process has exited. */
  onExit?: (port: number) => void;
  /** Replaced by tests, so that nothing is started and nothing is contacted. */
  spawnProcess?: (file: string, args: string[], options: SpawnOptions) => LaunchedChild;
  probe?: (port: number, timeoutMs: number) => Promise<boolean>;
}

/**
 * Starts the program with `--remote-debugging-port=<port>` and waits for the endpoint. If the program was already running its own
 * instance is left alone: when the second instance exits without opening the port (single-instance lock) the result is NOT_DEBUGGABLE.
 */
export async function launchDebuggable(o: LaunchOptions): Promise<LaunchResult> {
  if (!fs.existsSync(o.exePath)) return { ok: false, status: "NO_PATH", reason: "the program's file was not found at " + o.exePath };
  const unsafe = unsafeDebugArgument([...(o.args ?? []), ...Object.values(o.env ?? {})]);
  if (unsafe !== null) return { ok: false, status: "FAILED", reason: "not started: " + unsafe };
  const port = o.port ?? (await freePort());
  const probe = o.probe ?? endpointAnswers;
  // Whatever already answers there is not the program about to be started, so it is never attached to.
  if (await probe(port, 400)) return { ok: false, status: "FAILED", port, reason: "not started: something else already answers on 127.0.0.1:" + port };
  let exited: number | null = null;
  let exitedAt = 0;
  const flag = o.noFlag !== true;
  const start: NonNullable<LaunchOptions["spawnProcess"]> = o.spawnProcess ?? spawn;
  const a11y = o.accessibility === true ? ["--force-renderer-accessibility"] : [];
  const child = start(o.exePath, [...(flag ? ["--remote-debugging-port=" + port, "--remote-allow-origins=http://127.0.0.1:" + port, ...a11y] : []), ...(o.args ?? [])], { stdio: "ignore", detached: true, windowsHide: false, ...(o.env !== undefined || o.extraEnv !== undefined ? { env: { ...process.env, ...o.extraEnv, ...o.env } } : {}) });
  const gone = (code: number) => {
    exited = code;
    exitedAt = Date.now();
    if (child.pid !== undefined) drop(child.pid);
    o.onExit?.(port);
  };
  child.on("exit", (code) => gone(code ?? 0));
  child.on("error", () => gone(-1));
  child.unref();
  if (child.pid !== undefined) {
    record({ pid: child.pid, exePath: o.exePath, port, flag, startedAt: Date.now(), owner: process.pid });
    o.onChild?.(child.pid);
  }
  const deadline = Date.now() + (o.waitMs ?? 60_000);
  let windowSince: number | null = null;
  while (Date.now() < deadline) {
    if (await probe(port, 800)) return { ok: true, status: "launched", port, ...(child.pid !== undefined ? { pid: child.pid } : {}), reason: "started " + path.basename(o.exePath) + " with a DevTools port on 127.0.0.1:" + port };
    // A program that ended may have started itself again with the port; that is not waited for as long as a slow start.
    if (exited !== null && (o.alreadyRunning === true || Date.now() - exitedAt >= EXIT_GRACE_MS)) break;
    // It ended and left no window either: it quits when it is given a port, and is not coming back.
    if (exited !== null && o.hasWindow !== undefined && Date.now() - exitedAt >= QUIT_GRACE_MS && !(await o.hasWindow().catch(() => true))) break;
    if (o.hasWindow !== undefined && o.alreadyRunning !== true) {
      if (windowSince === null && (await o.hasWindow().catch(() => false))) windowSince = Date.now();
      // The same after it started itself again under another process: a window without the port is all there will be.
      if (exited !== null && windowSince !== null && Date.now() - windowSince >= (o.windowGraceMs ?? 3_000)) break;
      if (exited === null && windowSince !== null && Date.now() - windowSince >= (o.windowGraceMs ?? 3_000)) {
        return { ok: false, status: "IGNORES_FLAG", port, ...(child.pid !== undefined ? { pid: child.pid } : {}), reason: path.basename(o.exePath) + " opened its window without a DevTools port (it ignores the flag), so its window is used through Windows UI Automation" };
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return {
    ok: false, status: o.alreadyRunning === true || exited !== null ? "NOT_DEBUGGABLE" : "FAILED", port,
    reason: o.alreadyRunning === true
      ? path.basename(o.exePath) + " is already running and handed the new start over to the running copy (single-instance lock), so no DevTools port opened. Harness-Studio did not close your running copy: quit it yourself and press Connect again to start it with the port, or use another way."
      : path.basename(o.exePath) + (exited !== null ? " ended without opening a DevTools port (it" : " did not open a DevTools port within " + Math.round((o.waitMs ?? 60_000) / 1000) + " s (it may not be an Electron/Chromium app, or it ignores the flag)."),
  };
}

/** A throwaway user-data-dir for tests that start their own browser. */
export function tempProfileDir(prefix = "vel-cdp-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
