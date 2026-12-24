/**
 * The ways a CLI agent can be reached, best first:
 *
 * - ACP: a live session over stdin/stdout (Agent Client Protocol). Streams its messages,
 *   thoughts and tool calls, and takes a chosen model. OpenCode, Gemini CLI, Goose…
 * - Headless: one prompt in, the answer out (`-p` / `exec` / `run`). agy, Codex, Claude Code…
 * - MCP worker: the agent is open and pulls tasks from Harness-Studio's MCP server, for agents with
 *   neither of the above (Freebuff).
 *
 * Each yields the same stream of chunks, so the router treats them alike.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { killTree } from "@harness-studio/harness";
import { acpPermissionChecker, runAcpAgent } from "../acp.js";
import { acpCommand, agentEnv, agentFile, cachedHelp, CLI_AGENTS, findCliAgents, leanArgs, unwrapShim, type AgentAccess, type FoundCliAgent } from "../agents.js";
import { cmdJoin } from "../connectors/cmd-args.js";

/** Arguments that switch an agent's approvals off, or let it run shell commands unasked (security plan F7). */
const DANGEROUS_FLAGS = new Set(["--yolo", "--yes-always", "--force", "--allow-all-tools", "--allow-all", "--full-auto", "--auto-approve", "--approve-all", "--no-confirm", "bypassPermissions"]);

/** The flags in `args` that skip approvals. `--yes-always` is exempt when the same line stops the agent suggesting shell commands (aider). */
export function dangerousFlags(args: readonly string[]): string[] {
  const noShell = args.includes("--no-suggest-shell-commands");
  return args.filter((a, i) => {
    // `--flag=value` counts the same as the flag, and as the value after it.
    const eq = a.startsWith("-") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const value = eq > 0 ? a.slice(eq + 1) : "";
    if (name === "--yes-always" && noShell) return false;
    if (DANGEROUS_FLAGS.has(name) || name.startsWith("--dangerously-") || value === "bypassPermissions") return true;
    if (name === "--approval-mode" && value.toLowerCase() === "yolo") return true;
    return args[i - 1] === "--approval-mode" && a.toLowerCase() === "yolo";
  });
}

/**
 * Throws when a command line would skip approvals but the access level is not `full`, or when `full` is asked for without the
 * request's explicit `fullConsent` (security plan F7). The last line of defence for ways, extra arguments and model arguments.
 * `approved` are the flags the router's approval gate (approval-gate.ts) allowed for this one call: only those pass below `full`.
 */
export function assertNoDangerousFlag(args: readonly string[], access: AgentAccess, fullConsent = false, approved: readonly string[] = []): void {
  const bad = dangerousFlags(args).filter((a) => !approved.includes(a));
  if (access !== "full" && bad.length > 0) throw new Error("Refusing to run with " + bad.join(" ") + " at '" + access + "' access");
  if (access === "full" && !fullConsent) throw new Error("Full access needs the request's explicit fullConsent");
}

export type Transport = "acp" | "headless" | "worker";

export type Chunk =
  | { type: "text"; text: string }
  | { type: "note"; text: string }
  | { type: "exit"; code: number | null; stderr: string };

export interface RunRequest {
  agentId: string;
  /** null: the model the agent's own settings pick. */
  model: string | null;
  task: string;
  cwd: string;
  access: AgentAccess;
  signal: AbortSignal;
  /**
   * A command line Harness-Studio worked out for this agent itself (connect.ts), used instead of the
   * agent's default one: `{prompt}`, `{schema}` and `{schemaJson}` are filled in here. `inline`
   * passes the task itself rather than a pointer to a file with it; only for a program started
   * without a shell.
   */
  way?: { args: string[]; inline: boolean };
  /** The reply shape: a file holding it (`{schema}`) and the JSON itself (`{schemaJson}`). */
  schema?: { file: string; json: string };
  /** Extra arguments for this run only (a session name, the chosen model and effort), added to the command line after the way's own. */
  extraArgs?: string[];
  /** Environment for this run on top of the agent's own (a harness-owned TEMP and config directory: run-sandbox.ts). */
  env?: Record<string, string>;
  /** Set only by the user's own explicit choice: required for `access: "full"` (nothing in the router sets it). */
  fullConsent?: boolean;
  /** The flags gateApproval allowed for this call (also in `extraArgs`): the only approval-skipping flags let through below `full`. */
  approvedArgs?: string[];
}

export type Runner = (req: RunRequest) => AsyncGenerator<Chunk>;

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

let agentsCache: { at: number; agents: FoundCliAgent[] } | null = null;
/** The CLI agents installed here and which ways in each has (cached for a minute). */
export async function installedAgents(): Promise<FoundCliAgent[]> {
  if (agentsCache === null || Date.now() - agentsCache.at > 60_000) agentsCache = { at: Date.now(), agents: await findCliAgents() };
  return agentsCache.agents;
}

/** The ways in an agent has, best first. */
export function waysFor(agent: FoundCliAgent | undefined, workerConnected: boolean): Transport[] {
  const ways: Transport[] = [];
  if (agent?.acp === true) ways.push("acp");
  if (agent !== undefined && agent.ready && CLI_AGENTS.find((d) => d.id === agent.id)?.acpOnly !== true) ways.push("headless");
  if (workerConnected) ways.push("worker");
  return ways;
}

/** Writes the task to a file the agent is told to read, so nothing from it passes through a shell. */
function taskFileFor(cwd: string, task: string): { file: string; relative: string } {
  const dir = path.join(cwd, ".harness", "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "task-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + ".md");
  fs.writeFileSync(file, task, "utf-8");
  return { file, relative: path.relative(cwd, file).replace(/\\/g, "/") };
}

const POINTER = (relative: string) => "Do the task described in the file " + relative + " in this folder. Read that file first. Then reply to the user directly with the result";

/** A queue that turns child-process callbacks into an async stream. */
function channel<T>() {
  const items: T[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  return {
    push(item: T) {
      items.push(item);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *drain(): AsyncGenerator<T> {
      while (true) {
        while (items.length > 0) yield items.shift()!;
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    },
  };
}

/** Headless: one prompt, the agent's printed answer streamed back as it comes. */
export const runHeadless: Runner = async function* ({ agentId, model, task, cwd, access, signal, way, schema, extraArgs, env, fullConsent, approvedArgs }) {
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  if (def === undefined) throw new Error("Unknown agent " + agentId);
  const file = await agentFile(def);
  if (file === null) throw new Error(def.name + " isn't installed");
  // An npm wrapper is started as the program it wraps, so no cmd reads the arguments.
  const unwrapped = unwrapShim(file);
  const shell = unwrapped === null && /\.(cmd|bat)$/i.test(file);
  // Windows caps a command line at 32k characters, and control characters / newlines go in a task file instead of argv.
  const direct = way?.inline === true && !shell && task.length <= 28_000 && !/[\r\n\0]/.test(task);
  const prompt = direct ? task : POINTER("PENDING");
  const fill = (a: string, p: string) => (a === "{prompt}" ? p : a === "{schema}" ? (schema?.file ?? "") : a === "{schemaJson}" ? (schema?.json ?? "") : a);
  // The command line is built and checked BEFORE the task file is written, so a refusal leaves nothing behind.
  const build = (p: string): string[] => {
    const own = way !== undefined ? way.args.map((a) => fill(a, p)) : def.args(p, access, cachedHelp(def.id));
    return [...own, ...leanArgs(def.id, cachedHelp(def.id)), ...(extraArgs ?? []), ...(model !== null && def.modelArgs !== undefined ? def.modelArgs(model) : []), ...(def.dirArgs?.(cwd) ?? [])];
  };
  assertNoDangerousFlag(build(prompt), access, fullConsent === true, approvedArgs);
  const { file: taskFile, relative } = taskFileFor(cwd, direct ? "" : task);
  const args = build(direct ? task : POINTER(relative));
  // Through cmd, quotes and the like would be read as shell syntax; spawned directly they are not. Control characters
  // are refused either way (a NUL or a line break cannot be passed to a program in an argument). A long prompt goes in
  // a file, but the way's own flags (a reply schema, a model name) stay on the command line: for a direct program that
  // is still not a shell, so the prompt's length must not turn a working way into a refusal.
  if (args.some((a) => /[\r\n\0]/.test(a)) || (shell && args.some((a) => /["%&|<>^!]/.test(a)))) {
    fs.rmSync(taskFile, { force: true });
    throw new Error("Refusing to pass shell characters to " + def.name);
  }
  const child = shell
    ? spawn(cmdJoin(file, args), { cwd, env: { ...agentEnv(agentId, cwd), ...(env ?? {}) }, windowsHide: true, shell: process.env.ComSpec ?? "cmd.exe", stdio: ["ignore", "pipe", "pipe"] })
    : spawn(unwrapped?.command ?? file, [...(unwrapped?.prefix ?? []), ...args], { cwd, env: { ...agentEnv(agentId, cwd), ...(env ?? {}) }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => {
    if (child.pid !== undefined) void killTree(child.pid).catch(() => child.kill());
  };
  signal.addEventListener("abort", stop, { once: true });
  const out = channel<Chunk>();
  let stderr = "";
  let finished = false;
  child.stdout?.on("data", (d: Buffer) => out.push({ type: "text", text: d.toString().replace(ANSI, "") }));
  child.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString().replace(ANSI, "")).slice(-20_000);
  });
  child.on("error", (e) => {
    stderr += e.message;
  });
  child.on("close", (code) => {
    finished = true;
    out.push({ type: "exit", code, stderr });
    out.close();
  });
  try {
    yield* out.drain();
  } finally {
    signal.removeEventListener("abort", stop);
    if (!finished) stop();
    try {
      fs.rmSync(taskFile, { force: true });
    } catch { /* left for the OS */ }
  }
};

/** ACP: a live session on the chosen model; what it says and does streams back. */
export const runAcp: Runner = async function* ({ agentId, model, task, cwd, access, signal }) {
  const command = await acpCommand(agentId);
  const out = channel<Chunk>();
  let answer = "";
  const done = runAcpAgent({
    command,
    cwd,
    task,
    access,
    ...(model !== null ? { modelId: model } : {}),
    signal,
    checkPermission: acpPermissionChecker(cwd, access),
    env: agentEnv(agentId, cwd),
    onProgress: (p) => {
      if (p.kind === "message") {
        answer += p.text;
        out.push({ type: "text", text: p.text });
      } else if (p.kind === "tool" || p.kind === "plan") out.push({ type: "note", text: p.text });
    },
  }).then(
    (result) => {
      // Text that came only in the final result, not as it went.
      if (result.output.trim() !== "" && answer.trim() === "") out.push({ type: "text", text: result.output });
      out.push({ type: "exit", code: result.stopReason === "refusal" || result.stopReason === "error" ? 1 : 0, stderr: result.stopReason === "end_turn" ? "" : "stop reason: " + result.stopReason });
      out.close();
    },
    (e: unknown) => {
      out.push({ type: "exit", code: 1, stderr: (e as Error).message });
      out.close();
    },
  );
  yield* out.drain();
  await done;
};

/** MCP worker: the task goes on Harness-Studio's queue and the open agent picks it up. */
export function workerRunner(run: (agentId: string, task: string, signal: AbortSignal) => Promise<{ output: string; limitReached: boolean } | null>): Runner {
  return async function* ({ agentId, task, signal }) {
    yield { type: "note", text: "Waiting for " + agentId + " to pick up the task over MCP…" };
    const result = await run(agentId, task, signal);
    if (result === null) {
      yield { type: "exit", code: 1, stderr: signal.aborted ? "stopped" : "no answer" };
      return;
    }
    if (result.output !== "") yield { type: "text", text: result.output };
    yield { type: "exit", code: result.limitReached ? 1 : 0, stderr: result.limitReached ? "the worker reported a usage limit" : "" };
  };
}
