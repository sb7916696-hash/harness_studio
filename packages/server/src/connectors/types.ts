/**
 * Shared types of the generic connector layer. Everything here is data-driven: no type or
 * function in src/connectors names a particular app. Every side effect goes through
 * `ConnectorDeps`, so each probe and the planner can be tested with fakes.
 */

export interface ExecOptions {
  timeoutMs: number;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  env?: Record<string, string>;
  cwd?: string;
  /** "close" (default): stdin is closed at once so a program that reads stdin sees EOF. "open": left open (hang test). */
  stdin?: "close" | "open";
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  ms: number;
  /** ENOENT, EINVAL, ... when the program could not be started at all. */
  spawnError?: string;
}

/** A live child with line-oriented stdout (JSON-RPC over stdio). */
export interface LineSession {
  write(text: string): void;
  /** Resolves with the first stdout line the predicate accepts, or null on timeout/exit. */
  waitFor(pred: (line: string) => boolean, timeoutMs: number): Promise<string | null>;
  lines(): string[];
  stderr(): string;
  /** Kills the whole process tree and resolves when it is gone. */
  kill(): Promise<void>;
  exited(): boolean;
}

export interface PtySession {
  write(text: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
}

export interface SpawnOptions {
  env?: Record<string, string>;
  cwd?: string;
}

export interface FsLike {
  exists(p: string): boolean;
  readFile(p: string): string | null;
  /** Names in a directory, or null when it cannot be listed. */
  readdir(p: string): string[] | null;
  /** Size in bytes, or null. */
  size(p: string): number | null;
}

export interface HttpResult {
  status: number;
  body: string;
}

export interface ConnectorDeps {
  exec(command: string, args: string[], opts: ExecOptions): Promise<ExecResult>;
  session(command: string, args: string[], opts?: SpawnOptions): LineSession | null;
  /** null when no pseudo-terminal is available here. */
  pty(command: string, args: string[], opts?: SpawnOptions & { cols?: number; rows?: number }): Promise<PtySession | null>;
  fs: FsLike;
  http(method: "GET" | "POST", url: string, timeoutMs: number, body?: string): Promise<HttpResult | null>;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The thing to probe: a program on PATH (or a path) plus fixed leading args. */
export interface Target {
  /** Name as the user knows it (`mytool`) or a path. */
  command: string;
  /** Arguments that always come first (a node script for a fake CLI). */
  baseArgs?: string[];
  /** Profile key when the command alone is not unique (a program inside a WSL distro starts as `wsl.exe -d <distro> --exec <path>`). */
  key?: string;
}

export interface ResolvedTarget extends Target {
  /** Absolute path found via PATH/PATHEXT, or null when not found. */
  resolved: string | null;
  kind: "exe" | "cmd-shim" | "ps1-shim" | "script" | "app-execution-alias" | "unknown";
  notes: string[];
}

export type MechanismId =
  | "acp"
  | "http-api"
  | "headless-structured"
  | "headless-text"
  | "mcp-worker"
  | "pty"
  | "electron-cdp"
  | "webview2-cdp"
  | "browser-cdp"
  | "uia"
  | "java-access-bridge"
  | "deeplink"
  | "clipboard-sendinput"
  | "ocr-vision"
  | "human-like";

/** Result classes of trying a way. `needs-login` and `needs-payment` are never "failed". */
export type Outcome = "ok" | "needs-login" | "needs-payment" | "needs-approval" | "failed" | "timeout" | "not-applicable";
