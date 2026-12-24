/**
 * Per-task isolation for every call Harness-Studio makes through a user's AI application.
 *
 * The rule: a routed call never touches the user's own sessions, history or settings. It gets
 *  - a NEW session (never --continue / --resume / ACP session/load of one the user made), and
 *  - one harness-owned directory holding everything the call needs: its config file, its
 *    reply-schema files (unique names), a scratch dir (TEMP/TMP/TMPDIR point here) and a record.
 *
 * The directory lives under the harness data dir (not the user's project), is created fresh per
 * task, and `dispose()` removes only that directory (refusing anything that is not a direct,
 * marked child of its root). Which flags give a new session, and which are forbidden, is DATA
 * (`SESSION_POLICY`), keyed by agent id with a safe default.
 *
 * Not isolated on purpose: login state. HOME / XDG_* / CODEX_HOME style overrides would hide the
 * user's sign-in from the agent, so they are NOT set (docs/engineering/SESSION_ISOLATION.md).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MARKER = ".thevel-sandbox";
const STALE_MS = 24 * 60 * 60_000;

/** Where sandboxes live: `HARNESS_SANDBOX_DIR`, else the harness data dir (tests: the OS temp dir). */
export function sandboxRoot(): string {
  if (process.env.HARNESS_SANDBOX_DIR !== undefined && process.env.HARNESS_SANDBOX_DIR !== "") return path.resolve(process.env.HARNESS_SANDBOX_DIR);
  if (process.env.VITEST !== undefined) return path.join(os.tmpdir(), "thevel-run-sandboxes");
  return path.join(os.homedir(), ".harness", "data", "run-sandboxes");
}

/* ----------------------------- session policy ----------------------------- */

export interface SessionPolicy {
  /** How a NEW session is obtained for this agent (for the record and the docs). */
  fresh: string;
  /** Flags that resume or continue an existing session; never allowed in a harness call. */
  forbiddenFlags: string[];
  /** Leading arguments (subcommands) that resume one (`codex exec resume`, `amp threads continue`). */
  forbiddenWords: string[];
  /** Flags that stop the agent saving this call's session, added only when its help lists them. */
  ephemeralFlags: string[];
}

/** Long flags that mean "resume / continue something" in any agent; forbidden for all. */
const DEFAULT_POLICY: SessionPolicy = {
  fresh: "one-shot invocation (a new session each time unless a forbidden flag is given)",
  forbiddenFlags: ["--continue", "--resume", "--session", "--session-id", "--last", "--fork-session", "--restore-chat-history", "--load-session", "--conversation-id", "--thread"],
  forbiddenWords: [],
  ephemeralFlags: [],
};

/** Per-agent additions to the default (short flags are only forbidden where they mean resume). */
const AGENT_POLICY: Record<string, Partial<SessionPolicy>> = {
  "claude-code": { forbiddenFlags: ["-c", "-r"], ephemeralFlags: ["--no-session-persistence"] },
  codex: { forbiddenWords: ["resume"], ephemeralFlags: ["--ephemeral"] },
  "gemini-cli": { forbiddenFlags: ["-r"] },
  "cursor-agent": { forbiddenFlags: ["-r"] },
  "copilot-cli": { forbiddenFlags: ["-r"] },
  opencode: { fresh: "LOCAL-HTTP: POST /session per call (deleted after); ACP: session/new only", forbiddenFlags: ["-c", "-s"] },
  goose: { forbiddenFlags: ["-r", "-n"] },
  droid: { forbiddenFlags: ["-s"] },
  amp: { forbiddenWords: ["threads"] },
  freebuff: { fresh: "never --continue; PTY/print mode starts a fresh session" },
  aider: { fresh: "one-shot; chat/input history files are redirected into the sandbox (env)" },
};

/** The policy for an agent: the default, plus whatever the table adds for it. */
export function sessionPolicy(agentId: string): SessionPolicy {
  const own = AGENT_POLICY[agentId];
  if (own === undefined) return { ...DEFAULT_POLICY, forbiddenFlags: [...DEFAULT_POLICY.forbiddenFlags] };
  return {
    fresh: own.fresh ?? DEFAULT_POLICY.fresh,
    forbiddenFlags: [...new Set([...DEFAULT_POLICY.forbiddenFlags, ...(own.forbiddenFlags ?? [])])],
    forbiddenWords: [...new Set([...DEFAULT_POLICY.forbiddenWords, ...(own.forbiddenWords ?? [])])],
    ephemeralFlags: [...(own.ephemeralFlags ?? [])],
  };
}

/** The forbidden session flags / subcommands found in an argument list (empty when it is safe). */
export function forbiddenIn(agentId: string, args: readonly string[]): string[] {
  const policy = sessionPolicy(agentId);
  const found: string[] = [];
  for (const a of args) {
    if (!a.startsWith("-")) continue;
    for (const f of policy.forbiddenFlags) if (a === f || a.startsWith(f + "=")) found.push(f);
  }
  // Subcommands sit at the front (`exec resume`, `threads continue`); later words are the prompt.
  for (const w of policy.forbiddenWords) if (args.slice(0, 2).includes(w)) found.push(w);
  return found;
}

/** Throws when a harness call's arguments would resume or continue a session. */
export function assertFreshSession(agentId: string, args: readonly string[]): void {
  const found = forbiddenIn(agentId, args);
  if (found.length > 0) throw new Error("Refusing to run " + agentId + " with " + found.join(", ") + ": a harness call must start a new session, never resume the user's.");
}

/** Flags that stop the agent keeping this call's session, for the ones its help actually lists. */
export function ephemeralArgs(agentId: string, help: string): string[] {
  return sessionPolicy(agentId).ephemeralFlags.filter((f) => new RegExp("(?:^|[\\s,|])" + f.replace(/[-]/g, "\\-") + "(?![\\w-])").test(help));
}

/* ------------------------------ environment ------------------------------ */

/** Per-agent environment overrides, from the agent's documented variables; paths are in the sandbox. */
const AGENT_ENV: Record<string, (p: (name: string) => string) => Record<string, string>> = {
  // https://opencode.ai/docs/config: OPENCODE_CONFIG is an extra config file, merged under the user's.
  opencode: (p) => ({ OPENCODE_CONFIG: p("opencode.json") }),
  // Aider writes its chat / input / LLM history into the working folder unless told otherwise, and offers URLs / release notes.
  aider: (p) => ({
    AIDER_CHAT_HISTORY_FILE: p("aider.chat.history.md"),
    AIDER_INPUT_HISTORY_FILE: p("aider.input.history"),
    AIDER_LLM_HISTORY_FILE: p("aider.llm.history"),
    AIDER_GIT: "false",
    AIDER_GITIGNORE: "false",
    AIDER_BROWSER: "false",
    AIDER_GUI: "false",
    AIDER_SHOW_RELEASE_NOTES: "false",
    AIDER_SHOW_MODEL_WARNINGS: "false",
    AIDER_DETECT_URLS: "false",
    AIDER_CHECK_UPDATE: "false",
    AIDER_ANALYTICS: "false",
  }),
};

/** The config a harness-owned OpenCode starts with: nothing shared, nothing updated. */
const OPENCODE_CONFIG = { $schema: "https://opencode.ai/config.json", share: "disabled", autoupdate: false };

/* -------------------------------- sandbox -------------------------------- */

export interface RunSandbox {
  readonly id: string;
  readonly taskId: string;
  readonly agentId: string;
  /** The sandbox directory (a direct child of the root). */
  readonly dir: string;
  readonly root: string;
  /** The scratch directory (TEMP / TMP / TMPDIR point here). */
  readonly scratch: string;
  readonly disposed: boolean;
  /** A path inside the sandbox; throws for anything that would leave it. */
  path(name: string): string;
  /** Writes a file inside the sandbox (parents created) and returns its path. */
  write(name: string, content: string): string;
  /** Writes a reply-schema file with a name unique to this sandbox and returns its path. */
  schemaFile(schema: unknown): string;
  /** Merges facts (a session id, the command line) into the record file. */
  record(patch: Record<string, unknown>): void;
  /** Environment overrides for the agent process: its config file, history files, TEMP. */
  env(): Record<string, string>;
  sessionPolicy(agentId?: string): SessionPolicy;
  /** Removes the sandbox directory and nothing else; safe to call twice. */
  dispose(): void;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "x";

/** Removes a sandbox directory, but only a direct, marked child of `root`; throws for anything else. */
export function removeSandboxDir(root: string, dir: string): void {
  const r = path.resolve(root);
  const d = path.resolve(dir);
  if (path.dirname(d) !== r || d === r) throw new Error("Refusing to remove " + d + ": it is not a sandbox directly inside " + r);
  if (!fs.existsSync(path.join(d, MARKER))) {
    if (!fs.existsSync(d)) return;
    throw new Error("Refusing to remove " + d + ": it has no sandbox marker");
  }
  try {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch { /* a file still open on Windows: the stale sweep removes it later */ }
}

/** Removes sandboxes left by a crashed run (older than `maxAgeMs`). Best effort. */
export function sweepStaleSandboxes(root: string, maxAgeMs = STALE_MS, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf-8")) as { createdAt?: number };
      if (typeof meta.createdAt === "number" && now - meta.createdAt > maxAgeMs) {
        removeSandboxDir(root, dir);
        removed++;
      }
    } catch { /* not a sandbox, or unreadable: left alone */ }
  }
  return removed;
}

const swept = new Set<string>();

export function createRunSandbox(opts: { taskId: string; agentId: string; root?: string }): RunSandbox {
  const root = path.resolve(opts.root ?? sandboxRoot());
  fs.mkdirSync(root, { recursive: true });
  if (!swept.has(root)) {
    swept.add(root);
    sweepStaleSandboxes(root);
  }
  const id = safe(opts.agentId) + "-" + safe(opts.taskId) + "-" + crypto.randomBytes(5).toString("hex");
  const dir = path.join(root, id);
  fs.mkdirSync(dir); // not recursive: an existing directory is an error, never shared
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ id, taskId: opts.taskId, agentId: opts.agentId, createdAt: Date.now(), pid: process.pid }));
  const scratch = path.join(dir, "scratch");
  fs.mkdirSync(scratch);
  const recordFile = path.join(dir, "record.json");
  let record: Record<string, unknown> = { id, taskId: opts.taskId, agentId: opts.agentId, createdAt: new Date().toISOString() };
  const flush = () => {
    try {
      fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
    } catch { /* the record is a courtesy */ }
  };
  flush();
  let disposed = false;
  let schemas = 0;

  const inside = (name: string): string => {
    if (disposed) throw new Error("The sandbox " + id + " was disposed");
    if (path.isAbsolute(name)) throw new Error("A sandbox path must be relative: " + name);
    const full = path.resolve(dir, name);
    const rel = path.relative(dir, full);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Path leaves the sandbox: " + name);
    return full;
  };

  const sb: RunSandbox = {
    id,
    taskId: opts.taskId,
    agentId: opts.agentId,
    dir,
    root,
    scratch,
    get disposed() {
      return disposed;
    },
    path: inside,
    write(name, content) {
      const full = inside(name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf-8");
      return full;
    },
    schemaFile(schema) {
      return sb.write("reply-schema-" + ++schemas + ".json", JSON.stringify(schema));
    },
    record(patch) {
      record = { ...record, ...patch };
      flush();
    },
    env() {
      const env: Record<string, string> = { TEMP: scratch, TMP: scratch, TMPDIR: scratch };
      if (opts.agentId === "opencode") sb.write("opencode.json", JSON.stringify(OPENCODE_CONFIG));
      Object.assign(env, AGENT_ENV[opts.agentId]?.(inside));
      return env;
    },
    sessionPolicy: (agentId = opts.agentId) => sessionPolicy(agentId),
    dispose() {
      if (disposed) return;
      disposed = true;
      removeSandboxDir(root, dir);
    },
  };
  return sb;
}
