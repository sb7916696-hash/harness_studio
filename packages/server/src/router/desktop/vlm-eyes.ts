/**
 * Mirage eyes: a local vision-language model that reads a window's pixels when
 * neither the accessibility tree nor Windows OCR sees anything (a canvas, a game,
 * a picture). Cactus-Compute/mirage is ~22 MB at 2-bit and runs on the CPU; the
 * engine and weights are downloaded once and then stay files on this machine, so
 * nothing about the user's screen leaves it.
 *
 * It is a last resort on purpose: loading takes a few seconds and a look takes a
 * few more, while the tree and OCR answer in milliseconds. Nothing is started
 * until a frame actually needs it, and the process is stopped again when idle.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVlmWorkerEnv } from "@harness-studio/harness";
import type { DesktopDriver, DesktopWindow } from "./driver.js";

/** One word Mirage read, with its box in the captured image's pixels. */
export interface VlmWord {
  text: string;
  rect: [number, number, number, number];
  score?: number;
}

export interface VlmObject {
  name: string;
  bbox?: number[];
  score?: number;
}

export interface VlmReading {
  /** The text it could read, in reading order (less exact than OCR, which is why OCR goes first). */
  lines: string[];
  words: VlmWord[];
  objects: VlmObject[];
  scene?: unknown;
  /** How long the model took, in milliseconds. */
  ms: number;
  /** Where the frame came from, when it came from a window. */
  capture?: { width: number; height: number; path: string };
}

export interface VlmStatus {
  ok: boolean;
  /** The interpreter that can import cactus, when there is one. */
  python: string | null;
  /** The cactus-compute version, when it can be imported. */
  version: string | null;
  /** Why it is not usable, when it is not. */
  reason?: string;
  /** True while the model is loaded in memory. */
  loaded: boolean;
}

interface MirageOptions {
  /** Overrides discovery of an interpreter (tests point at a stub). */
  python?: string;
  bridgePath?: string;
  /** The process is stopped after this long with nothing to do. */
  idleMs?: number;
  /** One frame's limit; a cold start also downloads the model. */
  callTimeoutMs?: number;
}

interface Pending {
  resolve: (value: { result: unknown; ms: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export function bridgeScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "mirage_bridge.py"), path.resolve(here, "..", "..", "..", "src", "router", "desktop", "mirage_bridge.py")];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0]!;
}

/** The interpreter to try next: the override, the venv the harness sets up, then PATH. */
export function pythonCandidates(): string[] {
  const out: string[] = [];
  const override = process.env.HARNESS_VLM_PYTHON;
  if (override !== undefined && override.trim() !== "") out.push(override);
  const home = path.join(os.homedir(), ".harness", "vlm", "venv");
  out.push(process.platform === "win32" ? path.join(home, "Scripts", "python.exe") : path.join(home, "bin", "python"));
  out.push(process.platform === "win32" ? "python.exe" : "python3", "python");
  return out.filter((p, i) => out.indexOf(p) === i);
}

/** Which interpreter can import cactus, and what it reports. Cached: the answer changes only on install. */
let discovery: Promise<{ python: string | null; version: string | null; reason?: string }> | null = null;

export function discoverPython(): Promise<{ python: string | null; version: string | null; reason?: string }> {
  if (discovery !== null) return discovery;
  discovery = (async () => {
    const reasons: string[] = [];
    for (const candidate of pythonCandidates()) {
      try {
        const out = execFileSync(
          candidate,
          ["-c", "import cactus,sys;print((getattr(cactus,'__version__',None) or 'unknown')+'|'+sys.version.split()[0])"],
          { encoding: "utf8", timeout: 30_000, windowsHide: true, env: { ...process.env, CACTUS_TELEMETRY: "0", DO_NOT_TRACK: "1" } },
        ).trim();
        const [version] = out.split("|");
        return { python: candidate, version: version ?? null };
      } catch (error) {
        const message = (error as Error).message.split("\n")[0] ?? "";
        reasons.push(path.basename(candidate) + ": " + message.slice(0, 160));
      }
    }
    return { python: null, version: null, reason: "no Python with cactus-compute (" + reasons.slice(0, 3).join("; ") + ")" };
  })();
  return discovery;
}

export class MirageEyes {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private idleTimer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private loaded = false;
  private version: string | null = null;

  constructor(private readonly opts: MirageOptions = {}) {}

  /** Whether the eyes can run at all, without starting the model. */
  async status(): Promise<VlmStatus> {
    if (this.opts.python !== undefined) return { ok: true, python: this.opts.python, version: this.version, loaded: this.proc !== null };
    const found = await discoverPython();
    return {
      ok: found.python !== null,
      python: found.python,
      version: found.version ?? this.version,
      loaded: this.proc !== null,
      ...(found.reason !== undefined ? { reason: found.reason } : {}),
    };
  }

  /** A window's pixels through Mirage. The frame is deleted afterwards. */
  async describeWindow(driver: DesktopDriver, window: DesktopWindow, sections: string[] = ["text", "objects"]): Promise<VlmReading> {
    if (driver.captureWindow === undefined) throw new Error("this driver cannot capture pixels");
    const shot = await driver.captureWindow(window);
    try {
      const reading = await this.describeFile(shot.path, sections);
      return { ...reading, capture: { width: shot.width, height: shot.height, path: shot.path } };
    } finally {
      fs.rm(shot.path, { force: true }, () => undefined);
    }
  }

  /** Reads an image file. Serialized: one model, one frame at a time. */
  describeFile(image: string, sections: string[] = ["text", "objects"]): Promise<VlmReading> {
    return this.enqueue(async (proc) => {
      const { result: raw, ms } = await this.request(proc, { op: "describe", image, sections });
      const result = raw as {
        text?: Array<{ string?: string; bbox?: number[]; score?: number }>;
        objects?: Array<{ name?: string; bbox?: number[]; score?: number }>;
        scene?: unknown;
      };
      const words: VlmWord[] = [];
      const lines: string[] = [];
      for (const item of result.text ?? []) {
        const text = (item.string ?? "").trim();
        if (text === "") continue;
        lines.push(text);
        const b = item.bbox;
        if (Array.isArray(b) && b.length === 4) {
          words.push({ text, rect: [b[0]!, b[1]!, b[2]!, b[3]!], ...(item.score !== undefined ? { score: item.score } : {}) });
        }
      }
      return {
        lines,
        words,
        objects: (result.objects ?? []).filter((o) => (o.name ?? "").trim() !== "").map((o) => ({ name: (o.name ?? "").trim(), ...(o.bbox !== undefined ? { bbox: o.bbox } : {}), ...(o.score !== undefined ? { score: o.score } : {}) })),
        ...(result.scene !== undefined ? { scene: result.scene } : {}),
        ms,
      };
    });
  }

  /** Stops the model process; the next look starts it again. */
  close(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const proc = this.proc;
    this.proc = null;
    this.starting = null;
    this.loaded = false;
    this.buffer = "";
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("the vision model was stopped"));
    }
    this.pending.clear();
    if (proc !== null) {
      try {
        proc.stdin.write(JSON.stringify({ id: 0, op: "quit" }) + "\n");
      } catch { /* already gone */ }
      try {
        proc.kill();
      } catch { /* already gone */ }
    }
  }

  private enqueue<T>(work: (proc: ChildProcessWithoutNullStreams) => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const proc = await this.start();
      this.touch();
      return work(proc);
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async start(): Promise<ChildProcessWithoutNullStreams> {
    if (this.proc !== null) return this.proc;
    if (this.starting !== null) return this.starting;
    this.starting = (async () => {
      const python = this.opts.python ?? (await discoverPython()).python;
      if (python === null) throw new Error("no Python with cactus-compute; install it with `pip install cactus-compute`");
      const script = this.opts.bridgePath ?? bridgeScriptPath();
      const proc = spawn(python, ["-u", script], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: buildVlmWorkerEnv(),
      });
      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");
      let stderr = "";
      proc.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2_000);
      });
      proc.stdout.on("data", (chunk: string) => this.onData(chunk));
      proc.on("exit", (code) => {
        if (this.proc === proc) this.proc = null;
        this.starting = null;
        this.loaded = false;
        const why = "the vision model stopped" + (code === null ? "" : " (exit " + code + ")") + (stderr.trim() === "" ? "" : ": " + stderr.trim().split("\n").pop());
        for (const [, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new Error(why));
        }
        this.pending.clear();
      });
      proc.on("error", (error) => {
        const failed = this.pending;
        this.pending.clear();
        for (const [, pending] of failed) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
      });
      this.proc = proc;
      this.touch();
      return proc;
    })();
    try {
      return await this.starting;
    } catch (error) {
      this.starting = null;
      throw error;
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf("\n");
      if (line === "") continue;
      let message: { id?: number; ok?: boolean; result?: unknown; error?: string; ready?: boolean; version?: string | null };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (message.ready === true) {
        this.version = message.version ?? null;
        continue;
      }
      if (message.id === undefined) continue;
      const pending = this.pending.get(message.id);
      if (pending === undefined) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        this.loaded = true;
        pending.resolve({ result: message.result, ms: typeof (message as { ms?: number }).ms === "number" ? (message as { ms: number }).ms : 0 });
      } else {
        pending.reject(new Error(message.error ?? "the vision model failed"));
      }
    }
  }

  private request(proc: ChildProcessWithoutNullStreams, body: Record<string, unknown>): Promise<{ result: unknown; ms: number }> {
    const id = this.nextId++;
    const timeoutMs = this.opts.callTimeoutMs ?? 180_000;
    return new Promise<{ result: unknown; ms: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("the vision model did not answer in " + Math.round(timeoutMs / 1000) + " s"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(JSON.stringify({ id, ...body }) + "\n");
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  /** Keeps the model loaded while it is being used; stops it after 60s idle for laptop RAM friendliness. */
  private touch(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), this.opts.idleMs ?? 60_000);
    this.idleTimer.unref?.();
  }
}

let shared: MirageEyes | null = null;

/** The process-wide eyes (one model, one process). */
export function mirageEyes(): MirageEyes {
  if (shared === null) shared = new MirageEyes();
  return shared;
}
