/**
 * Finding and starting Chromium/Electron apps that can be driven over the Chrome DevTools Protocol (cdp-driver.ts).
 *
 *  - DISCOVERY is read-only: the process list is read once and a program's command line says `--remote-debugging-port=N` when it was
 *    started debuggable (by the user, or by `launchDebuggable` below). Nothing is contacted but 127.0.0.1:N.
 *  - LAUNCH starts ANOTHER instance with the flag. It never kills, signals or touches the user's running copy. Many Electron apps hold a
 *    single-instance lock: the second instance then hands over to the first and exits, and the port never opens. That is reported
 *    honestly (NOT_DEBUGGABLE) with what the user can do; it is not worked around by killing anything.
 *  - Callers (DesktopManager) only reach this for an app that desktop control allows and after the host/terminal/browser refusals.
 *
 * Sources for the flags and caveats are in docs/engineering/live/desktop-connections.md.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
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
      execFile(fs.existsSync(ps) ? ps : "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 }, (err, out) => {
        if (err !== null) return resolve([]);
        try {
          const raw = JSON.parse(out) as unknown;
          const rows = (Array.isArray(raw) ? raw : [raw]) as Array<{ ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null }>;
          resolve(rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name ?? "", cmd: r.CommandLine ?? "" })));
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
    out.push({ port: Number(m[1]), pid: p.pid, exe: p.name });
  }
  return out;
}

/** A free TCP port on the loopback interface. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export interface LaunchResult {
  ok: boolean;
  /** attached: it was already debuggable; launched: a new instance with the flag answered; the others say why not. */
  status: "attached" | "launched" | "NOT_DEBUGGABLE" | "NO_PATH" | "FAILED";
  port?: number;
  pid?: number;
  reason: string;
}

/** Whether a DevTools endpoint answers on the port. */
export async function endpointAnswers(port: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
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
  /** Do not add `--remote-debugging-port` to the command line (the port is opened through `env` instead). */
  noFlag?: boolean;
  /** Called with the child so a test can clean up exactly it. */
  onChild?: (pid: number) => void;
}

/**
 * Starts the program with `--remote-debugging-port=<port>` and waits for the endpoint. If the program was already running its own
 * instance is left alone: when the second instance exits without opening the port (single-instance lock) the result is NOT_DEBUGGABLE.
 */
export async function launchDebuggable(o: LaunchOptions): Promise<LaunchResult> {
  if (!fs.existsSync(o.exePath)) return { ok: false, status: "NO_PATH", reason: "the program's file was not found at " + o.exePath };
  const port = o.port ?? (await freePort());
  let exited: number | null = null;
  const child = spawn(o.exePath, [...(o.noFlag === true ? [] : ["--remote-debugging-port=" + port, "--remote-allow-origins=http://127.0.0.1:" + port]), ...(o.args ?? [])], { stdio: "ignore", detached: true, windowsHide: false, ...(o.env !== undefined ? { env: { ...process.env, ...o.env } } : {}) });
  child.on("exit", (code) => { exited = code ?? 0; });
  child.on("error", () => { exited = -1; });
  child.unref();
  if (child.pid !== undefined) o.onChild?.(child.pid);
  const deadline = Date.now() + (o.waitMs ?? 20_000);
  while (Date.now() < deadline) {
    if (await endpointAnswers(port, 800)) return { ok: true, status: "launched", port, ...(child.pid !== undefined ? { pid: child.pid } : {}), reason: "started " + path.basename(o.exePath) + " with a DevTools port on 127.0.0.1:" + port };
    if (exited !== null && o.alreadyRunning === true) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  return {
    ok: false, status: o.alreadyRunning === true || exited !== null ? "NOT_DEBUGGABLE" : "FAILED", port,
    reason: o.alreadyRunning === true
      ? path.basename(o.exePath) + " is already running and handed the new start over to the running copy (single-instance lock), so no DevTools port opened. THE-VEL did not close your running copy: quit it yourself and press Connect again to start it with the port, or use another way."
      : path.basename(o.exePath) + " did not open a DevTools port within " + Math.round((o.waitMs ?? 20_000) / 1000) + " s (it may not be an Electron/Chromium app, or it ignores the flag).",
  };
}

/** A throwaway user-data-dir for tests that start their own browser. */
export function tempProfileDir(prefix = "vel-cdp-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
