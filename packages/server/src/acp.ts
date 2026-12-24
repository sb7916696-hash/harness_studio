/**
 * Agent Client Protocol (ACP) client: drives a coding agent that speaks ACP over stdio as a
 * live session, the way an editor does. Harness-Studio is the client: it sends the task, streams the
 * agent's progress, answers its file reads and writes (inside the workspace only), and
 * answers its permission requests by the session's mode and the Reviewer gate.
 *
 * Protocol: newline-delimited JSON-RPC 2.0. Client → agent: initialize, session/new,
 * session/prompt, session/set_model, session/cancel. Agent → client: session/update
 * (notification), session/request_permission, fs/read_text_file, fs/write_text_file.
 * https://agentclientprotocol.com
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { killTree, sensitivePathEffect } from "@harness-studio/harness";
import { globalRedactor } from "./vault/redactor.js";
import type { AgentAccess } from "./agents.js";
import { cmdJoin } from "./connectors/cmd-args.js";

export interface AcpModel {
  modelId: string;
  name: string;
}

export interface AcpProgress {
  kind: "message" | "thought" | "tool" | "plan";
  text: string;
}

/** Decides one permission request: true to allow. */
export type AcpPermissionCheck = (request: { title: string; kind: string; detail: string; rawInput?: unknown }) => Promise<boolean>;

/** A caller that passes no checker gets none: every request is refused (security plan F13). */
const denyAll: AcpPermissionCheck = async () => false;

export interface AcpRunResult {
  output: string;
  stopReason: string;
  models: AcpModel[];
  currentModelId: string | null;
  /** Files the agent wrote through Harness-Studio. */
  written: string[];
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** Tool kinds each access level may do without asking further. */
const ALLOWED: Record<AgentAccess, Set<string>> = {
  read: new Set(["read", "search", "think", "fetch"]),
  edit: new Set(["read", "search", "think", "fetch", "edit", "move"]),
  full: new Set(["read", "search", "think", "fetch", "edit", "move", "delete", "execute", "other"]),
};

/** Real path of a target that may not exist yet: the nearest existing ancestor's real path plus the missing tail. A dangling link is refused (a write would follow it). */
function realTarget(full: string): string {
  const tail: string[] = [];
  let cur = full;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse());
    } catch {
      try {
        fs.lstatSync(cur);
        throw new Error("Outside the workspace: unresolvable link " + full);
      } catch (e) {
        if ((e as Error).message.startsWith("Outside the workspace")) throw e;
      }
      const parent = path.dirname(cur);
      if (parent === cur) throw new Error("Outside the workspace: " + full);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const within = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
};

/** The workspace file a request names. Refuses text and real-path escapes (symlinks, junctions) and secret files (same deny list as the harness tools). */
export function inside(root: string, file: string): string {
  const full = path.resolve(root, file);
  if (!within(root, full)) throw new Error("Outside the workspace: " + file);
  const real = realTarget(full);
  if (!within(fs.realpathSync(root), real)) throw new Error("Outside the workspace (real path leaves it): " + file);
  if (sensitivePathEffect(full) === "deny" || sensitivePathEffect(real) === "deny") throw new Error("Refused: secret file " + path.basename(full));
  return full;
}

/** Every path a tool call's input names (`path`, `file_path`, `filePath`, and lists of them), or null when the input is not an object. */
function pathsOf(rawInput: unknown): string[] | null {
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) return null;
  const o = rawInput as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ["path", "file_path", "filePath", "paths", "file_paths", "source", "destination", "target"]) {
    const v = o[k];
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) {
      for (const x of v) if (typeof x === "string") out.push(x);
    } else if (v !== undefined && v !== null) return null; // a shape we cannot read: refused by the caller
  }
  return out;
}

/**
 * The permission check for a routed run (security plan F13). Read-class kinds (read, search, think, fetch) are allowed; `edit`
 * and `move` only when every path in the tool input is inside the workspace and not a secret file (`inside`) and at least one
 * path is named; `delete`, `execute` and `other` only at `full` access. Each decision is written to the redacted ACP log.
 */
export function acpPermissionChecker(cwd: string, access: AgentAccess): AcpPermissionCheck {
  return async (req) => {
    let allowed = false;
    let why = "";
    if (req.kind === "read" || req.kind === "search" || req.kind === "think" || req.kind === "fetch") allowed = true;
    else if (req.kind === "edit" || req.kind === "move") {
      const paths = pathsOf(req.rawInput);
      if (paths === null || paths.length === 0) why = "no readable path in the tool input";
      else {
        try {
          for (const p of paths) inside(cwd, p);
          allowed = true;
        } catch (e) {
          why = (e as Error).message;
        }
      }
    } else allowed = access === "full";
    logLine("# permission ", (allowed ? "allow " : "deny ") + req.kind + " " + req.title + (why !== "" ? " (" + why + ")" : ""), 300);
    return allowed;
  };
}

/** One raw protocol line for THEVEL_ACP_LOG: secrets scrubbed before it is cut, so a cut cannot leave a token prefix. */
function logLine(prefix: string, text: string, max: number): void {
  const target = process.env.THEVEL_ACP_LOG;
  if (target === undefined) return;
  fs.appendFileSync(target, prefix + globalRedactor.redact(text).slice(0, max) + "\n");
}

/**
 * An npm-installed agent starts cold in 40-70 s on this machine (Copilot CLI 67 s, Gemini CLI 39 s, measured
 * 2026-11-24, `initialize` + `session/new` together); the old 60 s limit on `initialize` alone cut those off.
 */
const INITIALIZE_MS = 150_000;


/** The commands a text ends with, with nothing but space after them; none when the first is an echo of an earlier one. */
export function closingCommands(text: string): string {
  const tail = /(?:<tool_call>(?:(?!<tool_call>)[\s\S])*?<\/tool_call>\s*)+$/.exec(text.trimEnd());
  if (tail === null || /(?:YOU:|`)\s*$/.test(text.slice(0, tail.index))) return "";
  return tail[0];
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private sessionId: string | null = null;
  private output = "";
  private thoughts = "";
  private readonly written = new Set<string>();
  models: AcpModel[] = [];
  currentModelId: string | null = null;
  /** Told of every tool request that was refused, with what it wanted to do (acp-brain.ts runs a refused file change itself). */
  onRefused: ((request: { kind: string; rawInput?: unknown; content?: unknown }) => void) | null = null;
  /** Set when the agent lists its models as a config option, which is then how they are switched. */
  private modelOption: string | null = null;
  /** The mode choices the agent lists (a "mode" config option, or the older `modes` field), and how they are switched. */
  modes: string[] = [];
  private modeOption: string | null = null;

  constructor(
    private readonly command: { file: string; args: string[]; shell: boolean },
    private readonly cwd: string,
    private readonly access: AgentAccess,
    private onProgress: (p: AcpProgress) => void = () => undefined,
    private checkPermission: AcpPermissionCheck = denyAll,
  ) {}

  /** A session started ahead of time is handed to a run with that run's handlers. */
  useHandlers(onProgress: (p: AcpProgress) => void = () => undefined, checkPermission: AcpPermissionCheck = denyAll): void {
    this.onProgress = onProgress;
    this.checkPermission = checkPermission;
  }

  private send(message: Record<string, unknown>): void {
    logLine(">> ", JSON.stringify(message), 600);
    this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  private request<T>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + " timed out"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  async start(env: NodeJS.ProcessEnv): Promise<void> {
    const child = this.command.shell
      ? spawn(cmdJoin(this.command.file, this.command.args), { cwd: this.cwd, env, shell: process.env.ComSpec ?? true, windowsHide: true })
      : spawn(this.command.file, this.command.args, { cwd: this.cwd, env, windowsHide: true });
    this.child = child;
    child.stderr.on("data", () => undefined);
    child.on("exit", () => {
      for (const p of this.pending.values()) p.reject(new Error("The agent exited"));
      this.pending.clear();
    });
    readline.createInterface({ input: child.stdout }).on("line", (line) => void this.receive(line));
    await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: this.access !== "read" }, terminal: false },
      clientInfo: { name: "the-vel", version: "0.1.0" },
    }, INITIALIZE_MS);
    const session = await this.request<{
      sessionId: string;
      models?: { availableModels?: Array<{ modelId: string; name?: string }>; currentModelId?: string };
      modes?: { availableModes?: Array<{ id: string }> };
      configOptions?: Array<{ id: string; category?: string; currentValue?: string; options?: Array<{ value: string; name?: string }> }>;
    }>("session/new", { cwd: this.cwd, mcpServers: [] }, 3 * 60_000);
    this.sessionId = session.sessionId;
    // OpenCode lists its agents as a "mode" config option (build, plan, and the user's own); others use `modes`.
    const modeOpt = session.configOptions?.find((o) => o.category === "mode" || o.id === "mode");
    if (modeOpt !== undefined) {
      this.modeOption = modeOpt.id;
      this.modes = (modeOpt.options ?? []).map((o) => o.value);
    } else {
      this.modes = (session.modes?.availableModes ?? []).map((m) => m.id);
    }
    // Agents report their models in one of two ways: the older "models" field, or a "model" config option.
    const option = session.configOptions?.find((o) => o.category === "model" || o.id === "model");
    if (option !== undefined) {
      this.modelOption = option.id;
      this.models = (option.options ?? []).map((o) => ({ modelId: o.value, name: o.name ?? o.value }));
      this.currentModelId = option.currentValue ?? null;
    } else {
      this.models = (session.models?.availableModels ?? []).map((m) => ({ modelId: m.modelId, name: m.name ?? m.modelId }));
      this.currentModelId = session.models?.currentModelId ?? null;
    }
  }

  /** Switches the agent's own model, when it offers that. */
  async setModel(modelId: string): Promise<boolean> {
    if (this.sessionId === null || !this.models.some((m) => m.modelId === modelId) || modelId === this.currentModelId) return false;
    try {
      if (this.modelOption !== null) await this.request("session/set_config_option", { sessionId: this.sessionId, configId: this.modelOption, value: modelId });
      else await this.request("session/set_model", { sessionId: this.sessionId, modelId });
      this.currentModelId = modelId;
      return true;
    } catch {
      return false;
    }
  }

  async prompt(text: string, signal: AbortSignal, timeoutMs = 45 * 60_000): Promise<{ stopReason: string }> {
    if (this.sessionId === null) throw new Error("No ACP session");
    const onAbort = (): void => {
      if (this.sessionId !== null) this.send({ method: "session/cancel", params: { sessionId: this.sessionId } });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.request<{ stopReason: string }>("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, timeoutMs);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** What the agent said since the last call, then forgotten: one prompt's answer in a long session. */
  takeOutput(): string {
    let out = this.output;
    // Thoughts are not an answer: taken as one, a turn that did nothing read as a finished reply. Only commands the reasoning
    // ENDS with count; one quoted along the way (an earlier step being thought over) must never run again.
    if (out.trim() === "") out = closingCommands(this.thoughts);
    this.output = "";
    this.thoughts = "";
    return out;
  }

  /**
   * Switches the agent's mode (e.g. "plan", or a harness-defined agent), when it lists that mode. The
   * "mode" config option is used where the agent has one, else `session/set_mode`. False when the agent
   * doesn't offer the mode or refuses it.
   */
  async setMode(modeId: string): Promise<boolean> {
    if (this.sessionId === null) return false;
    // A listed mode set is the judge: an unlisted one is not sent (agents that list none are tried, as before).
    if (this.modes.length > 0 && !this.modes.includes(modeId)) return false;
    try {
      if (this.modeOption !== null) await this.request("session/set_config_option", { sessionId: this.sessionId, configId: this.modeOption, value: modeId });
      else await this.request("session/set_mode", { sessionId: this.sessionId, modeId });
      return true;
    } catch {
      return false;
    }
  }

  get alive(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  result(stopReason: string): AcpRunResult {
    return { output: this.output.trim(), stopReason, models: this.models, currentModelId: this.currentModelId, written: [...this.written] };
  }

  /** Ends the agent and waits until it has gone, so it never outlives its task. */
  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null || child.pid === undefined) return;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin.end();
    await killTree(child.pid);
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5_000))]);
  }

  private async receive(line: string): Promise<void> {
    logLine("", line, 2000);
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; data?: { details?: unknown } } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (message.method === undefined && message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new Error((message.error.message ?? "ACP error") + (typeof message.error.data?.details === "string" && message.error.data.details !== "" ? ": " + message.error.data.details : "")));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === "session/update") {
      this.update((message.params?.update ?? {}) as Record<string, unknown>);
      return;
    }
    if (message.id === undefined) return;
    const reply = (result: unknown): void => this.send({ id: message.id, result });
    const fail = (why: string): void => this.send({ id: message.id, error: { code: -32000, message: why } });
    const params = message.params ?? {};
    try {
      if (message.method === "fs/read_text_file") {
        const text = fs.readFileSync(inside(this.cwd, String(params.path)), "utf-8");
        const lines = text.split("\n");
        const start = typeof params.line === "number" ? Math.max(0, params.line - 1) : 0;
        const end = typeof params.limit === "number" ? start + params.limit : lines.length;
        reply({ content: lines.slice(start, end).join("\n") });
      } else if (message.method === "fs/write_text_file") {
        if (this.access === "read") return fail("This session only allows reading.");
        const file = inside(this.cwd, String(params.path));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(params.content), "utf-8");
        this.written.add(path.relative(this.cwd, file).replace(/\\/g, "/"));
        reply(null);
      } else if (message.method === "session/request_permission") {
        const toolCall = (params.toolCall ?? {}) as { title?: string; kind?: string; rawInput?: unknown; content?: unknown };
        const options = (params.options ?? []) as Array<{ optionId: string; kind: string }>;
        const kind = toolCall.kind ?? "other";
        const allowed = ALLOWED[this.access].has(kind) && (await this.checkPermission({ title: toolCall.title ?? kind, kind, detail: JSON.stringify(toolCall.rawInput ?? {}).slice(0, 2000), rawInput: toolCall.rawInput }));
        if (!allowed) this.onRefused?.({ kind, rawInput: toolCall.rawInput, content: toolCall.content });
        const choice = options.find((o) => o.kind === (allowed ? "allow_once" : "reject_once")) ?? options.find((o) => o.kind.startsWith(allowed ? "allow" : "reject"));
        this.onProgress({ kind: "tool", text: (allowed ? "Allowed: " : "Refused: ") + (toolCall.title ?? kind) });
        reply(choice === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: choice.optionId } });
      } else {
        fail("Not supported: " + String(message.method));
      }
    } catch (e) {
      fail((e as Error).message);
    }
  }

  private update(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    const content = update.content as { type?: string; text?: string; reasoning?: string } | undefined;
    const chunkText = content?.text ?? content?.reasoning ?? "";
    if (kind === "agent_message_chunk" && content?.type === "text") {
      this.output += content.text ?? "";
      this.onProgress({ kind: "message", text: content.text ?? "" });
    } else if ((kind === "agent_thought_chunk" || kind === "agent_reasoning_chunk" || kind === "reasoning_chunk") && chunkText !== "") {
      this.thoughts += chunkText;
      this.onProgress({ kind: "thought", text: chunkText });
    } else if (kind === "tool_call" && typeof update.title === "string") {
      this.onProgress({ kind: "tool", text: update.title });
    } else if (kind === "plan" && Array.isArray(update.entries)) {
      this.onProgress({ kind: "plan", text: (update.entries as Array<{ content?: string }>).map((e) => e.content ?? "").join("; ") });
    } else if (kind === "current_model_update" || kind === "model_update") {
      const id = (update.modelId ?? update.currentModelId) as string | undefined;
      if (id !== undefined) this.currentModelId = id;
    }
  }
}

/** One task, start to finish, in a fresh session. */
/**
 * Sessions started ahead of time, one per agent, folder and access level. Starting one can
 * take minutes (an agent connects its own MCP servers first), so Harness-Studio does it at startup and
 * again after each run, and a prompt finds one ready.
 */
const warm = new Map<string, Promise<AcpClient | null>>();
const warmKey = (command: { file: string; args: string[] }, cwd: string, access: AgentAccess) => [command.file, ...command.args, cwd, access].join("|");

export function prewarmAcp(command: { file: string; args: string[]; shell: boolean }, cwd: string, access: AgentAccess, env: NodeJS.ProcessEnv): Promise<boolean> {
  const key = warmKey(command, cwd, access);
  if (!warm.has(key)) {
    const client = new AcpClient(command, cwd, access);
    warm.set(key, client.start(env).then(() => client, async () => {
      await client.close().catch(() => undefined);
      warm.delete(key);
      return null;
    }));
  }
  return warm.get(key)!.then((c) => c !== null);
}

async function takeWarm(command: { file: string; args: string[] }, cwd: string, access: AgentAccess): Promise<AcpClient | null> {
  const key = warmKey(command, cwd, access);
  const pending = warm.get(key);
  if (pending === undefined) return null;
  warm.delete(key);
  return pending;
}

/** Closes every warm session (on shutdown). */
export async function closeWarmAcp(): Promise<void> {
  const all = [...warm.values()];
  warm.clear();
  await Promise.all(all.map(async (p) => (await p)?.close().catch(() => undefined)));
}

export async function runAcpAgent(opts: {
  command: { file: string; args: string[]; shell: boolean };
  cwd: string;
  task: string;
  access: AgentAccess;
  modelId?: string;
  signal: AbortSignal;
  onProgress?: (p: AcpProgress) => void;
  checkPermission?: AcpPermissionCheck;
  env: NodeJS.ProcessEnv;
}): Promise<AcpRunResult> {
  const ready = await takeWarm(opts.command, opts.cwd, opts.access);
  const client = ready ?? new AcpClient(opts.command, opts.cwd, opts.access, opts.onProgress, opts.checkPermission);
  if (ready !== null) client.useHandlers(opts.onProgress, opts.checkPermission);
  // The next run gets a session that is already started.
  prewarmAcp(opts.command, opts.cwd, opts.access, opts.env);
  try {
    if (ready === null) await client.start(opts.env);
    if (opts.modelId !== undefined && opts.modelId !== "default") await client.setModel(opts.modelId);
    const { stopReason } = await client.prompt(opts.task, opts.signal);
    return client.result(stopReason);
  } finally {
    await client.close();
  }
}

/** The models an ACP agent offers, from a session that is started and closed again. */
export async function listAcpModels(command: { file: string; args: string[]; shell: boolean }, cwd: string, env: NodeJS.ProcessEnv): Promise<{ models: AcpModel[]; currentModelId: string | null }> {
  const client = new AcpClient(command, cwd, "read");
  try {
    await client.start(env);
    return { models: client.models, currentModelId: client.currentModelId };
  } finally {
    await client.close();
  }
}
