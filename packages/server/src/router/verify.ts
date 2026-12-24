/**
 * The harness's own verification of a routed turn that changed files (docs/engineering/VERIFICATION.md).
 *
 * - detectVerifyCommand: finds the project's own check from the workspace, data-driven and ordered: the user's override first, then
 *   package.json scripts (test, typecheck, build, lint), pytest/tox, cargo, go, a Makefile `test` target, Gradle/Maven wrappers.
 *   Nothing is guessed: no file, no command, and the turn is reported `unverified`.
 * - runVerification: runs it through an `exec` the caller gives. In the app that is the harness's own Bash tool behind the session's
 *   permission engine (harnessExec), so a verification is a command the agent could have run and follows the same approval rules.
 *   Hard timeout, abortable, output tail redacted.
 * - verifyAndRepair: verify, and on a failure hand the tail back to the model for up to two repair rounds.
 */
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../browser/selection-payload.js";

export const DEFAULT_VERIFY_TIMEOUT_MS = 180_000;
export const MIN_VERIFY_TIMEOUT_MS = 1_000;
export const MAX_VERIFY_TIMEOUT_MS = 600_000;
export const TAIL_CHARS = 4_000;
export const MAX_REPAIR_ROUNDS = 2;
const MAX_COMMAND_CHARS = 500;

export interface VerifyCommand {
  command: string;
  /** Where it came from: "override", "package.json: test", "pytest", "Cargo.toml"... */
  source: string;
}

export type VerifyStatus = "pass" | "fail" | "unverified";

export interface VerifyResult {
  status: VerifyStatus;
  command: string | null;
  source: string | null;
  exitCode: number | null;
  durationMs: number;
  /** The last TAIL_CHARS of the output, with secret shapes removed. */
  tail: string;
  timedOut: boolean;
  aborted: boolean;
  /** Why it did not run or what went wrong, in plain words (unverified, timeouts). */
  reason?: string;
}

/** A command line the user typed as `verifyCommand`: one line of printable text. Null when it is not usable. */
export function validateVerifyCommand(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (v === "" || v.length > MAX_COMMAND_CHARS) return null;
  // One line only: a newline would be a second command the user never read.
  if (/[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
}

export function validateVerifyTimeout(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.round(value);
  return n < MIN_VERIFY_TIMEOUT_MS || n > MAX_VERIFY_TIMEOUT_MS ? null : n;
}

export interface VerifySettings {
  command: string | null;
  timeoutMs: number;
  /** Plain-words notes about a setting that was present but ignored. */
  notes: string[];
}

function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * `verifyCommand` (and `verifyTimeoutMs`) for a workspace: the folder's own `.harness/settings.json` (only when the folder is
 * trusted, like the folder's other rules), else the user's settings: `verifyCommands[<workspace path>]`, else `verifyCommand`.
 * An invalid value is ignored with a note, never run.
 */
export function readVerifySettings(workspace: string, userHome: string, opts: { projectTrusted?: boolean } = {}): VerifySettings {
  const notes: string[] = [];
  const docs: Array<{ where: string; doc: Record<string, unknown>; byWorkspace: boolean }> = [];
  if (opts.projectTrusted !== false) docs.push({ where: "the folder's .harness/settings.json", doc: readJson(path.join(workspace, ".harness", "settings.json")), byWorkspace: false });
  docs.push({ where: "your user settings", doc: readJson(path.join(userHome, ".harness", "settings.json")), byWorkspace: true });
  let command: string | null = null;
  let timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS;
  let timeoutSet = false;
  for (const { where, doc, byWorkspace } of docs) {
    if (command === null) {
      const mapped = byWorkspace && doc.verifyCommands !== null && typeof doc.verifyCommands === "object" ? (doc.verifyCommands as Record<string, unknown>)[workspace] ?? (doc.verifyCommands as Record<string, unknown>)[workspace.split("\\").join("/")] : undefined;
      for (const raw of [mapped, doc.verifyCommand]) {
        if (raw === undefined) continue;
        const ok = validateVerifyCommand(raw);
        if (ok !== null) { command = ok; break; }
        notes.push("verifyCommand in " + where + " is not usable (it must be one line, at most " + MAX_COMMAND_CHARS + " characters): ignored.");
      }
    }
    if (!timeoutSet && doc.verifyTimeoutMs !== undefined) {
      const t = validateVerifyTimeout(doc.verifyTimeoutMs);
      if (t !== null) { timeoutMs = t; timeoutSet = true; } else notes.push("verifyTimeoutMs in " + where + " must be between " + MIN_VERIFY_TIMEOUT_MS + " and " + MAX_VERIFY_TIMEOUT_MS + ": ignored.");
    }
  }
  return { command, timeoutMs, notes };
}

// ---- detection ----

const NPM_DEFAULT_TEST = /no test specified/i;

/** package.json script names, in the order they are tried. Data, not code paths. */
const SCRIPT_ORDER: Array<{ label: string; names: string[] }> = [
  { label: "test", names: ["test"] },
  { label: "typecheck", names: ["typecheck", "type-check", "tsc", "check-types"] },
  { label: "build", names: ["build"] },
  { label: "lint", names: ["lint"] },
];

const exists = (workspace: string, rel: string): boolean => {
  try { return fs.existsSync(path.join(workspace, rel)); } catch { return false; }
};
const read = (workspace: string, rel: string): string => {
  try { return fs.readFileSync(path.join(workspace, rel), "utf8"); } catch { return ""; }
};

function packageRunner(workspace: string): { test: string; run: (script: string) => string; name: string } {
  if (exists(workspace, "pnpm-lock.yaml")) return { name: "pnpm", test: "pnpm test", run: (s) => "pnpm run " + s };
  if (exists(workspace, "yarn.lock")) return { name: "yarn", test: "yarn test", run: (s) => "yarn run " + s };
  return { name: "npm", test: "npm test", run: (s) => "npm run " + s };
}

function fromPackageJson(workspace: string): VerifyCommand | null {
  const raw = read(workspace, "package.json");
  if (raw === "") return null;
  let scripts: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(raw) as { scripts?: unknown };
    if (pkg.scripts !== null && typeof pkg.scripts === "object") scripts = pkg.scripts as Record<string, unknown>;
  } catch {
    return null;
  }
  const runner = packageRunner(workspace);
  for (const { label, names } of SCRIPT_ORDER) {
    for (const name of names) {
      const body = scripts[name];
      if (typeof body !== "string" || body.trim() === "") continue;
      if (name === "test" && NPM_DEFAULT_TEST.test(body)) continue;
      return { command: name === "test" ? runner.test : runner.run(name), source: "package.json: " + label + (name === label ? "" : " (" + name + ")") };
    }
  }
  return null;
}

const isWindowsHost = (): boolean => process.platform === "win32";

interface Ecosystem {
  source: string;
  detect(workspace: string): string | null;
}

/** Test files of Node's own test runner, which needs no package.json: found by name in the usual folders and by what they import. */
function hasNodeTests(workspace: string): boolean {
  for (const dir of ["tests", "test", "__tests__", "src", "."]) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(workspace, dir)).slice(0, 200);
    } catch {
      continue;
    }
    for (const name of names) {
      if (/(?:^test[-.]|[-._]test\.)[^/]*[cm]?js$/.test(name) && /(?:from\s*|require\(\s*)["']node:test["']/.test(read(workspace, path.join(dir, name)))) return true;
    }
  }
  return false;
}

/** After package.json, in this order. */
const ECOSYSTEMS: Ecosystem[] = [
  {
    source: "pytest",
    detect: (w) => {
      if (exists(w, "pytest.ini") || exists(w, "tox.ini")) return "python -m pytest -q";
      if (/\[tool\.pytest|\[tool\.tox|\[tool:pytest\]|\[pytest\]/.test(read(w, "pyproject.toml") + "\n" + read(w, "setup.cfg"))) return "python -m pytest -q";
      return exists(w, "pyproject.toml") ? "python -m pytest -q" : null;
    },
  },
  { source: "Cargo.toml", detect: (w) => (exists(w, "Cargo.toml") ? "cargo test" : null) },
  { source: "go.mod", detect: (w) => (exists(w, "go.mod") ? "go test ./..." : null) },
  { source: "Makefile: test target", detect: (w) => (/^test\s*:/m.test(read(w, "Makefile") || read(w, "makefile") || read(w, "GNUmakefile")) ? "make test" : null) },
  {
    source: "Gradle wrapper",
    detect: (w) => (isWindowsHost() ? (exists(w, "gradlew.bat") ? "gradlew.bat test" : null) : exists(w, "gradlew") ? "./gradlew test" : null),
  },
  {
    source: "Maven wrapper",
    detect: (w) => (isWindowsHost() ? (exists(w, "mvnw.cmd") ? "mvnw.cmd test" : null) : exists(w, "mvnw") ? "./mvnw test" : null),
  },
  // Last: a project that names its check in a file of its own means that one.
  { source: "node:test files", detect: (w) => (hasNodeTests(w) ? "node --test" : null) },
];

/** The project's own check, or null when the workspace names none. `override` is a validated user command and always wins. */
export function detectVerifyCommand(workspace: string, opts: { override?: string | null } = {}): VerifyCommand | null {
  const override = validateVerifyCommand(opts.override);
  if (override !== null) return { command: override, source: "override" };
  const pkg = fromPackageJson(workspace);
  if (pkg !== null) return pkg;
  for (const e of ECOSYSTEMS) {
    const command = e.detect(workspace);
    if (command !== null) return { command, source: e.source };
  }
  return null;
}

// ---- running ----

/** Secret shapes out, then only the last TAIL_CHARS. */
export function redactedTail(text: string, max = TAIL_CHARS): string {
  const redacted = redactText(text.replace(/\r\n/g, "\n"));
  return redacted.length > max ? "…" + redacted.slice(redacted.length - max) : redacted;
}

export interface ExecOutcome {
  /** Output as the shell tool gave it. */
  text: string;
  exitCode: number | null;
  /** The permission engine (or the user) refused the command: it never ran. */
  denied?: string;
}

export type ExecFn = (command: string, opts: { cwd: string; timeoutMs: number; signal: AbortSignal }) => Promise<ExecOutcome>;

const unverified = (cmd: VerifyCommand | null, reason: string, extra: Partial<VerifyResult> = {}): VerifyResult => ({
  status: "unverified", command: cmd?.command ?? null, source: cmd?.source ?? null, exitCode: null, durationMs: 0, tail: "", timedOut: false, aborted: false, reason, ...extra,
});

/** Runs one verification command with a hard timeout. Never throws. */
export async function runVerification(opts: { command: VerifyCommand; cwd: string; exec: ExecFn; timeoutMs?: number; signal?: AbortSignal; now?: () => number }): Promise<VerifyResult> {
  const now = opts.now ?? Date.now;
  const timeoutMs = Math.min(MAX_VERIFY_TIMEOUT_MS, Math.max(MIN_VERIFY_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS));
  const { command } = opts;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuter = (): void => controller.abort();
  if (opts.signal?.aborted === true) controller.abort();
  opts.signal?.addEventListener("abort", onOuter, { once: true });
  const started = now();
  try {
    const out = await opts.exec(command.command, { cwd: opts.cwd, timeoutMs, signal: controller.signal });
    const durationMs = now() - started;
    if (out.denied !== undefined) {
      return unverified(command, "the command was not allowed to run (" + redactText(out.denied).slice(0, 200) + ")", { durationMs });
    }
    const tail = redactedTail(out.text);
    if (timedOut) return { status: "fail", command: command.command, source: command.source, exitCode: null, durationMs, tail, timedOut: true, aborted: false, reason: "timed out after " + Math.round(timeoutMs / 1000) + "s" };
    if (controller.signal.aborted) return { status: "unverified", command: command.command, source: command.source, exitCode: null, durationMs, tail, timedOut: false, aborted: true, reason: "stopped before it finished" };
    return { status: out.exitCode === 0 ? "pass" : "fail", command: command.command, source: command.source, exitCode: out.exitCode, durationMs, tail, timedOut: false, aborted: false };
  } catch (e) {
    const durationMs = now() - started;
    if (timedOut) return { status: "fail", command: command.command, source: command.source, exitCode: null, durationMs, tail: "", timedOut: true, aborted: false, reason: "timed out after " + Math.round(timeoutMs / 1000) + "s" };
    if (controller.signal.aborted) return unverified(command, "stopped before it finished", { durationMs, aborted: true });
    return unverified(command, "could not run: " + redactText((e as Error).message).slice(0, 200), { durationMs });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuter);
  }
}

// ---- the harness's own command execution, behind its permission engine ----

/** The part of the harness's PermissionEngine a verification needs. */
export interface PermissionGate {
  check(call: { toolCallId: string; toolName: string; isReadOnly: boolean; input: unknown }): Promise<{ allowed: boolean; feedback?: string; updatedInput?: unknown }>;
}

/** The part of the harness's Bash tool a verification needs. */
export interface ShellTool {
  isReadOnly: boolean;
  execute(input: unknown, ctx: { workspaceRoot: string; readFiles: Map<string, { mtimeMs: number }>; signal: AbortSignal }): Promise<{ text: string; isError: boolean }>;
}

const CODE = /\(exit code: (-?\d+|killed)\)\s*$/;

/**
 * An ExecFn that is the agent's own Bash call: asked of the permission engine first (so a mode that needs approval raises the same
 * approval request, an auto mode runs it, a rule or plan mode can refuse it), then run by the Bash tool in the workspace.
 */
export function harnessExec(gate: PermissionGate, bash: ShellTool, workspaceRoot: string, newId: () => string = () => "verify-" + Date.now().toString(36)): ExecFn {
  return async (command, { cwd, timeoutMs, signal }) => {
    const input: Record<string, unknown> = { command, description: "Verify the change (the project's own check)", timeout: Math.min(MAX_VERIFY_TIMEOUT_MS, timeoutMs + 10_000) };
    const cwdRel = path.relative(path.resolve(workspaceRoot), path.resolve(cwd));
    if (cwdRel !== "" && !cwdRel.startsWith("..") && !path.isAbsolute(cwdRel)) input.cwd = cwdRel;
    const decision = await gate.check({ toolCallId: newId(), toolName: "Bash", isReadOnly: bash.isReadOnly, input });
    if (!decision.allowed) return { text: "", exitCode: null, denied: decision.feedback ?? "not allowed" };
    const ran = await bash.execute(decision.updatedInput ?? input, { workspaceRoot, readFiles: new Map(), signal });
    const m = CODE.exec(ran.text);
    const exitCode = m === null ? (ran.isError ? null : 0) : m[1] === "killed" ? null : Number(m[1]);
    return { text: m === null ? ran.text : ran.text.replace(CODE, "").trimEnd(), exitCode };
  };
}

// ---- verify, repair, verify ----

export interface VerifyLoopResult {
  /** The last verification (or the unverified reason). */
  final: VerifyResult;
  /** Every verification run, in order. */
  runs: VerifyResult[];
  /** Repair rounds the model was given. */
  repairRounds: number;
}

/** The sentence fed back to the model. */
export function repairPrompt(r: VerifyResult): string {
  const how = r.timedOut ? "timed out" : "exit " + String(r.exitCode ?? "?");
  return "Verification failed: " + (r.command ?? "?") + " " + how + ": " + (r.tail.trim() === "" ? "(no output)" : r.tail.trim()) + ". Fix it.";
}

/**
 * Verifies once; if it fails and fewer than `maxRepairs` rounds were used, hands the failure to the model (same session, via `repair`)
 * and verifies again. No command: `unverified`, said plainly. Stops when the run was aborted.
 */
export async function verifyAndRepair(opts: {
  detect: () => VerifyCommand | null;
  run: (command: VerifyCommand) => Promise<VerifyResult>;
  /** Gives the model the failure; resolves when its repair turn ended. `false`: the turn did not complete (stop repairing). */
  repair: (prompt: string, round: number) => Promise<boolean>;
  maxRepairs?: number;
  signal?: AbortSignal;
  /** Called before the next verification of the same command (e.g. to re-detect after the model edited package.json). */
  redetect?: boolean;
}): Promise<VerifyLoopResult> {
  const maxRepairs = opts.maxRepairs ?? MAX_REPAIR_ROUNDS;
  const aborted = (): boolean => opts.signal?.aborted === true;
  const runs: VerifyResult[] = [];
  let command = opts.detect();
  if (command === null) {
    const none = unverified(null, "no verification command found in this project (no override, package.json test/typecheck/build/lint script, node:test files, pytest/tox, Cargo.toml, go.mod, Makefile test target or Gradle/Maven wrapper)");
    return { final: none, runs: [none], repairRounds: 0 };
  }
  let rounds = 0;
  for (;;) {
    const result = await opts.run(command);
    runs.push(result);
    if (result.status !== "fail" || rounds >= maxRepairs || aborted()) return { final: result, runs, repairRounds: rounds };
    rounds++;
    const completed = await opts.repair(repairPrompt(result), rounds);
    if (!completed || aborted()) return { final: result, runs, repairRounds: rounds };
    if (opts.redetect === true) command = opts.detect() ?? command;
  }
}
