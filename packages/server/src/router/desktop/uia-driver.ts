/**
 * The Windows driver: one persistent PowerShell 5.1 process (desktop-driver.ps1) that talks Windows UI Automation and
 * user32, speaking line-delimited JSON on stdin/stdout. Started on the first call, killed after it has been idle for a
 * while and on abort. No npm package and no native module: PowerShell ships with Windows.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DesktopDriverError,
  type CopyResult,
  type OcrResult,
  type WindowCapture,
  type DesktopDriver,
  type DesktopWindow,
  type DriverSupport,
  type ForegroundInfo,
  type InsertMode,
  type InsertResult,
  type SnapshotLimits,
  type WindowSnapshot,
} from "./driver.js";

export interface UiaDriverOptions {
  /** Kill the PowerShell process after this long with nothing to do. */
  idleMs?: number;
  /** One call's limit; a call that takes longer stops the process. */
  callTimeoutMs?: number;
  /** The script (tests may point elsewhere). */
  scriptPath?: string;
  /** Called right before each request is written (tests use it to move the focus mid-run). */
  beforeOp?: (op: string, args: Record<string, unknown>) => Promise<void> | void;
}

/** Where the script is: next to this file (src), or in src when running from the compiled dist. */
export function driverScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "desktop-driver.ps1"), path.resolve(here, "..", "..", "..", "src", "router", "desktop", "desktop-driver.ps1")];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0]!;
}

function powershellExe(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(full) ? full : "powershell.exe";
}

/** JSON with every non-ASCII character escaped: the console code page never matters. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class UiaDriver implements DesktopDriver {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private idleTimer: NodeJS.Timeout | null = null;
  /** Calls are made one at a time: the screen has one foreground window. */
  private chain: Promise<unknown> = Promise.resolve();
  private generation = 0;
  /** How many times the process was started (tests: lazy start, idle kill). */
  starts = 0;

  constructor(private readonly opts: UiaDriverOptions = {}) {}

  supported(): DriverSupport {
    return process.platform === "win32" ? { ok: true } : { ok: false, reason: "unsupported on this platform (" + process.platform + "): the desktop driver uses Windows UI Automation; macOS (AX) and Linux (AT-SPI) drivers are not built yet" };
  }

  get running(): boolean {
    return this.proc !== null;
  }

  private killProcess(reason: string, code = "STOPPED"): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const proc = this.proc;
    this.proc = null;
    this.starting = null;
    this.generation++;
    this.buffer = "";
    if (proc !== null) {
      try {
        proc.stdin.end();
      } catch { /* closing anyway */ }
      // It ends by itself once its input closes, after putting the windows it kept out of sight back; stopped only when it hangs.
      const kill = setTimeout(() => {
        try {
          proc.kill();
        } catch { /* already gone */ }
      }, 2000);
      kill.unref();
      proc.once("exit", () => clearTimeout(kill));
    }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new DesktopDriverError(code, reason));
      this.pending.delete(id);
    }
  }

  private start(): Promise<ChildProcessWithoutNullStreams> {
    if (this.proc !== null) return Promise.resolve(this.proc);
    if (this.starting !== null) return this.starting;
    const support = this.supported();
    if (!support.ok) return Promise.reject(new DesktopDriverError("UNSUPPORTED", support.reason));
    const script = this.opts.scriptPath ?? driverScriptPath();
    if (!fs.existsSync(script)) return Promise.reject(new DesktopDriverError("START", "the driver script is missing: " + script));
    this.starts++;
    const gen = this.generation;
    this.starting = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      const proc = spawn(powershellExe(), ["-STA", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let ready = false;
      let stderr = "";
      const fail = (message: string) => {
        if (ready) return;
        clearTimeout(startTimer);
        try {
          proc.kill();
        } catch { /* gone */ }
        if (this.generation === gen) {
          this.proc = null;
          this.starting = null;
        }
        reject(new DesktopDriverError("START", message));
      };
      const startTimer = setTimeout(() => fail("the driver did not start within 40 s" + (stderr !== "" ? ": " + stderr.slice(0, 300) : "")), 40_000);
      proc.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-2000);
      });
      proc.on("error", (e) => fail("could not start PowerShell: " + e.message));
      proc.on("exit", (code) => {
        if (!ready) return fail("the driver exited with code " + code + (stderr !== "" ? ": " + stderr.slice(0, 300) : ""));
        if (this.proc === proc) this.killProcess("the driver process ended unexpectedly", "STOPPED");
      });
      proc.stdout.on("data", (d: Buffer) => {
        if (this.generation !== gen) return;
        this.buffer += d.toString("utf8");
        let at: number;
        while ((at = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, at).trim();
          this.buffer = this.buffer.slice(at + 1);
          if (line === "") continue;
          let msg: { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string; code?: string };
          try {
            msg = JSON.parse(line) as typeof msg;
          } catch {
            continue;
          }
          if (msg.ready === true && !ready) {
            ready = true;
            clearTimeout(startTimer);
            this.proc = proc;
            resolve(proc);
            continue;
          }
          if (typeof msg.id !== "number") continue;
          const p = this.pending.get(msg.id);
          if (p === undefined) continue;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok === true) p.resolve(msg.result);
          else p.reject(new DesktopDriverError(msg.code ?? "ERROR", msg.error ?? "driver error"));
        }
      });
    });
    return this.starting;
  }

  private armIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    const ms = this.opts.idleMs ?? 90_000;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.killProcess("idle", "STOPPED");
    }, ms);
    this.idleTimer.unref();
  }

  private call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const run = async (): Promise<T> => {
      await this.opts.beforeOp?.(op, args);
      const proc = await this.start();
      const id = this.nextId++;
      const timeoutMs = this.opts.callTimeoutMs ?? 60_000;
      const result = new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new DesktopDriverError("TIMEOUT", op + " took longer than " + Math.round(timeoutMs / 1000) + " s; the driver was stopped"));
          this.killProcess(op + " timed out", "TIMEOUT");
        }, timeoutMs);
        this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      });
      proc.stdin.write(asciiJson({ id, op, ...args }) + "\n");
      try {
        return await result;
      } finally {
        this.armIdle();
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private guard(w: DesktopWindow): { hwnd: number; pids: number[] } {
    return { hwnd: w.hwnd, pids: w.guardPids ?? [w.pid] };
  }

  async listWindows(target: { exe?: string; pids?: number[] }): Promise<DesktopWindow[]> {
    const r = await this.call<{ windows: DesktopWindow[] }>("listWindows", { exe: target.exe ?? "", pids: target.pids ?? [] });
    return r.windows;
  }

  async listAll(): Promise<DesktopWindow[]> {
    return (await this.call<{ windows: DesktopWindow[] }>("listWindows", { all: true })).windows;
  }

  async scroll(window: DesktopWindow, snapshot: number, id: string | undefined, direction: "up" | "down"): Promise<boolean> {
    return (await this.call<{ moved: boolean }>("scroll", { hwnd: window.hwnd, snap: snapshot, ...(id !== undefined ? { node: id } : {}), direction })).moved;
  }

  async ancestors(pid: number): Promise<Array<{ pid: number; exe: string }>> {
    return (await this.call<{ chain: Array<{ pid: number; exe: string }> }>("ancestors", { pid })).chain;
  }

  foregroundInfo(): Promise<ForegroundInfo> {
    return this.call<ForegroundInfo>("foregroundInfo");
  }

  foreground(window: DesktopWindow): Promise<{ ok: boolean; foreground: ForegroundInfo }> {
    return this.call("foreground", { hwnd: window.hwnd });
  }

  hideWindows(pids: number[], restore?: number, opts?: { behind?: boolean }): Promise<{ hidden: number }> {
    return this.call<{ hidden: number }>("hide", { pids, ...(restore !== undefined && restore !== 0 ? { restore } : {}), ...(opts?.behind === true ? { behind: true } : {}) });
  }

  veilWindows(pids: number[], restore: number | undefined, ms: number): Promise<{ hidden: number }> {
    return this.call<{ hidden: number }>("veil", { pids, ms, ...(restore !== undefined && restore !== 0 ? { restore } : {}) });
  }

  stayBehind(window: DesktopWindow, user: number, ms: number): Promise<{ returned: number }> {
    return this.call<{ returned: number }>("stayBehind", { pid: window.pid, restore: user, ms });
  }

  lift(window: DesktopWindow, user: number): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>("lift", { pid: window.pid, hwnd: window.hwnd, restore: user });
  }

  lower(window: DesktopWindow): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>("lower", { hwnd: window.hwnd });
  }

  holdUnseen(window: DesktopWindow): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>("hold", { hwnd: window.hwnd });
  }

  letBack(window: DesktopWindow, restore?: number): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>("let", { hwnd: window.hwnd, ...(restore !== undefined && restore !== 0 ? { restore } : {}) });
  }

  snapshot(window: DesktopWindow, limits: SnapshotLimits = {}): Promise<WindowSnapshot> {
    return this.call<WindowSnapshot>("snapshot", { hwnd: window.hwnd, ...limits });
  }

  async readValue(snapshot: number, id: string): Promise<string | null> {
    return (await this.call<{ value: string | null }>("value", { snap: snapshot, node: id })).value;
  }

  insert(window: DesktopWindow, snapshot: number, id: string, text: string, mode: InsertMode): Promise<InsertResult> {
    return this.call<InsertResult>("insert", { snap: snapshot, node: id, text, mode, guard: this.guard(window) });
  }

  async nudge(window: DesktopWindow, snapshot: number, id: string): Promise<boolean> {
    return (await this.call<{ nudged: boolean }>("nudge", { hwnd: window.hwnd, snap: snapshot, node: id })).nudged;
  }

  async clear(snapshot: number, id: string): Promise<boolean> {
    return (await this.call<{ cleared: boolean }>("clear", { snap: snapshot, node: id })).cleared;
  }

  async press(window: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void> {
    await this.call("press", { keys, guard: this.guard(window), ...(focus !== undefined ? { snap: focus.snapshot, node: focus.id } : {}) });
  }

  /** `background`: the Invoke pattern acts on the control itself, so no foreground check is needed (no key or mouse event is sent). */
  async invoke(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return (await this.call<{ invoked: string }>("invoke", { snap: snapshot, node: id, guard: this.guard(window), ...(opts?.background === true ? { background: true } : {}) })).invoked;
  }

  async wakeAccessibility(window: DesktopWindow): Promise<{ asked: number }> {
    return this.call<{ asked: number }>("wake", { hwnd: window.hwnd });
  }

  /** What came of a program that was started out of sight: taken over by the user, and what it started that still runs. */
  startedPrograms(pid: number): Promise<{ taken: boolean; programs: Array<{ pid: number; name: string }> }> {
    return this.call("started", { pid });
  }

  chooseFolder(window: DesktopWindow, folder: string): Promise<{ chosen: boolean; title?: string }> {
    return this.call<{ chosen: boolean; title?: string }>("chooseFolder", { pids: window.guardPids ?? [window.pid], folder });
  }

  copyText(window: DesktopWindow, snapshot: number, id: string, opts: { keys: boolean }): Promise<CopyResult> {
    return this.call<CopyResult>("copy", { snap: snapshot, node: id, keys: opts.keys, guard: this.guard(window) });
  }

  ocrWindow(window: DesktopWindow): Promise<OcrResult> {
    return this.call<OcrResult>("ocr", { hwnd: window.hwnd });
  }

  captureWindow(window: DesktopWindow): Promise<WindowCapture> {
    return this.call<WindowCapture>("capture", { hwnd: window.hwnd });
  }

  clickPoint(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return this.call<{ clicked: string }>("click", { snap: snapshot, node: id, guard: this.guard(window), background: opts?.background === true }).then((r) => r.clicked);
  }

  clickAt(window: DesktopWindow, point: [number, number], opts?: { background?: boolean }): Promise<void> {
    return this.call<{ clicked: boolean }>("clickat", { hwnd: window.hwnd, x: Math.round(point[0]), y: Math.round(point[1]), guard: this.guard(window), background: opts?.background === true }).then(() => undefined);
  }

  async collapse(_window: DesktopWindow, snapshot: number, id: string): Promise<boolean> {
    return (await this.call<{ closed: boolean }>("collapse", { snap: snapshot, node: id })).closed;
  }

  async expand(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return (await this.call<{ opened: string }>("expand", { snap: snapshot, node: id, guard: this.guard(window), ...(opts?.background === true ? { background: true } : {}) })).opened;
  }

  abort(): void {
    this.killProcess("stopped", "STOPPED");
  }

  close(): void {
    this.killProcess("closed", "STOPPED");
  }
}
