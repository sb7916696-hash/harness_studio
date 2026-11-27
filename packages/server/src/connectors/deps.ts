/** Real implementations of ConnectorDeps (child processes, node-pty, fs, http). */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { ConnectorDeps, ExecOptions, ExecResult, HttpResult, LineSession, PtySession, SpawnOptions } from "./types.js";

import { filteredEnv } from "./agent-env.js";
import { NO_BROWSER, withNoOpen } from "../quiet-processes.js";
import { cmdJoin, hasControlChar, isCmdSafeArg } from "./cmd-args.js";

/** Arguments that cmd.exe would interpret; a prompt containing them must not be passed inline to a .cmd shim (cmd-args.ts, security plan F9). */
export { isCmdSafeArg };

interface Launch {
  cmd: string;
  args: string[];
  verbatim: boolean;
}

/** Node refuses to spawn .cmd/.bat directly (EINVAL since the 2024 CVE fix), so they go through cmd.exe /c. */
export function launchSpec(command: string, args: string[], platform: NodeJS.Platform = process.platform): Launch {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    // Every argument goes through cmdQuote: one with | & ^ < > % ! " or a line break is refused (throws), the rest is quoted when needed.
    return { cmd: process.env["ComSpec"] ?? "cmd.exe", args: ["/d", "/s", "/c", '"' + cmdJoin(command, args) + '"'], verbatim: true };
  }
  if (platform === "win32" && /\.ps1$/i.test(command)) {
    if (args.some(hasControlChar)) throw new Error("Refusing an argument with a line break or NUL for a .ps1 script");
    return { cmd: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", command, ...args], verbatim: false };
  }
  return { cmd: command, args, verbatim: false };
}

export function killTreeSync(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    /* already gone */
  }
}

function mergedEnv(extra?: Record<string, string>, command?: string): NodeJS.ProcessEnv {
  // No program the connector layer starts may open the user's browser (Aider opened aider.chat/docs/llms/warnings.html on every run
  // with a model name it did not know). BROWSER is the standard setting; a command that succeeds and does nothing is used, and
  // a caller that sets BROWSER itself keeps its value (see quiet-processes.ts).
  // Not the whole environment: the program's base variables plus its vendor's own (agent-env.ts, security plan F10).
  const base = filteredEnv(process.env, command);
  const nodeOptions = withNoOpen(base["NODE_OPTIONS"]);
  return { ...base, BROWSER: NO_BROWSER, ...(nodeOptions !== undefined ? { NODE_OPTIONS: nodeOptions } : {}), ...extra };
}

export function realExec(command: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      const l = launchSpec(command, args);
      child = spawn(l.cmd, l.args, {
        cwd: opts.cwd,
        env: mergedEnv(opts.env, command),
        windowsHide: true,
        windowsVerbatimArguments: l.verbatim,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (e) {
      resolve({ stdout: "", stderr: "", code: null, timedOut: false, ms: 0, spawnError: (e as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    const finish = (code: number | null, spawnError?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(guard);
      resolve({ stdout, stderr, code, timedOut, ms: Date.now() - started, ...(spawnError !== undefined ? { spawnError } : {}) });
    };
    let guard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTreeSync(child.pid);
      guard = setTimeout(() => finish(null), 1500);
    }, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf-8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf-8")));
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => {
      // A grandchild may still hold the pipes; make sure nothing of the tree survives.
      if (!timedOut) killTreeSync(child.pid);
      finish(code);
    });
    child.stdin.on("error", () => undefined);
    if (opts.stdin === "open") {
      if (opts.input !== undefined) child.stdin.write(opts.input);
    } else child.stdin.end(opts.input ?? "");
  });
}

export function realSession(command: string, args: string[], opts: SpawnOptions = {}): LineSession | null {
  let child;
  try {
    const l = launchSpec(command, args);
    child = spawn(l.cmd, l.args, {
      cwd: opts.cwd,
      env: mergedEnv(opts.env, command),
      windowsHide: true,
      windowsVerbatimArguments: l.verbatim,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  } catch {
    return null;
  }
  const lines: string[] = [];
  let buf = "";
  let err = "";
  let exited = false;
  const waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((w) => w());
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString("utf-8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.trim() !== "") lines.push(line);
    }
    wake();
  });
  child.stderr.on("data", (d: Buffer) => (err += d.toString("utf-8")));
  child.on("error", () => {
    exited = true;
    wake();
  });
  child.on("close", () => {
    exited = true;
    wake();
  });
  child.stdin.on("error", () => undefined);
  let cursor = 0;
  return {
    write: (t) => {
      if (!exited) child.stdin.write(t);
    },
    async waitFor(pred, timeoutMs) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        while (cursor < lines.length) {
          const line = lines[cursor++]!;
          if (pred(line)) return line;
        }
        const left = end - Date.now();
        if (exited || left <= 0) return null;
        await new Promise<void>((r) => {
          const t = setTimeout(r, left);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
    lines: () => lines.slice(),
    stderr: () => err,
    async kill() {
      killTreeSync(child.pid);
      for (let i = 0; i < 30 && !exited; i++) await new Promise((r) => setTimeout(r, 50));
    },
    exited: () => exited,
  };
}

interface PtyModule {
  spawn(file: string, args: string[], o: Record<string, unknown>): {
    pid: number;
    onData(cb: (d: string) => void): void;
    onExit(cb: (e: { exitCode: number }) => void): void;
    write(d: string): void;
    kill(): void;
  };
}

export async function realPty(command: string, args: string[], opts: SpawnOptions & { cols?: number; rows?: number } = {}): Promise<PtySession | null> {
  try {
    const require = createRequire(import.meta.url);
    const pty = require("node-pty") as PtyModule;
    const l = launchSpec(command, args);
    const p = pty.spawn(l.cmd, l.args, { name: "xterm-256color", cols: opts.cols ?? 100, rows: opts.rows ?? 30, cwd: opts.cwd ?? process.cwd(), env: mergedEnv(opts.env, command) });
    let gone = false;
    p.onExit(() => {
      gone = true;
    });
    return {
      write: (d) => {
        if (!gone) p.write(d);
      },
      onData: (cb) => p.onData(cb),
      onExit: (cb) => p.onExit((e) => cb(e.exitCode)),
      kill: () => {
        // node-pty's kill() forks a console-list helper that prints "AttachConsole failed" for a process that already ended.
        if (gone) return;
        try {
          p.kill();
        } catch {
          /* gone */
        }
        killTreeSync(p.pid);
      },
    };
  } catch {
    return null;
  }
}

export const realFs = {
  exists: (p: string): boolean => fs.existsSync(p),
  readFile: (p: string): string | null => {
    try {
      return fs.readFileSync(p, "utf-8");
    } catch {
      return null;
    }
  },
  readdir: (p: string): string[] | null => {
    try {
      return fs.readdirSync(p);
    } catch {
      return null;
    }
  },
  size: (p: string): number | null => {
    try {
      return fs.statSync(p).size;
    } catch {
      return null;
    }
  },
};

export function realHttp(method: "GET" | "POST", url: string, timeoutMs: number, body?: string): Promise<HttpResult | null> {
  return new Promise((resolve) => {
    try {
      const req = http.request(url, { method, timeout: timeoutMs, headers: body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {} }, (res) => {
        let data = "";
        res.on("data", (d: Buffer) => (data += d.toString("utf-8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });
      req.on("error", () => resolve(null));
      if (body !== undefined) req.write(body);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

export function realDeps(): ConnectorDeps {
  return {
    exec: realExec,
    session: realSession,
    pty: realPty,
    fs: realFs,
    http: realHttp,
    env: process.env,
    platform: process.platform,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
