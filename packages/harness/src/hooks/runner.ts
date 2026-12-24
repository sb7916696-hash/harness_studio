/**
 * Hook runner (spec 4 / master §7.4): executes configured hooks out-of-process
 * with a JSON payload on stdin; exit 0 → parse stdout decision JSON; exit 2 →
 * hard block (stderr goes to the model); other codes → non-blocking warning.
 * PreToolUse chains `updatedInput` through each matching hook. Timeouts kill
 * the process tree and count as non-blocking no-decision.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { assertPublicUrl, SsrfError } from "../net/ssrf.js";
import {
  HOOK_EVENTS,
  hookMatcherMatches,
  loadHookConfigs,
  parseHookStdout,
  type HookConfig,
  type HookEventName,
  type HookPayload,
  type HookRunResult,
} from "./events.js";

export interface HookRunContext {
  sessionId: string;
  cwd: string;
}

/** snake_case aliases are the documented field names existing hook scripts read. */
function stdinPayload(payload: HookPayload): Record<string, unknown> {
  return {
    ...payload,
    hook_event_name: payload.event,
    session_id: payload.sessionId,
    ...(payload.toolName !== undefined ? { tool_name: payload.toolName } : {}),
    ...(payload.toolCallId !== undefined ? { tool_use_id: payload.toolCallId } : {}),
    ...(payload.permissionMode !== undefined ? { permission_mode: payload.permissionMode === "bypass" ? "bypassPermissions" : payload.permissionMode } : {}),
    ...(payload.transcriptPath !== undefined ? { transcript_path: payload.transcriptPath } : {}),
    ...(payload.output !== undefined ? { tool_response: payload.output } : {}),
  };
}

/** Asks the model to judge a prompt or agent hook; returns its reply. */
export type HookEvaluator = (request: { prompt: string; agent: boolean; model?: string; signal: AbortSignal }) => Promise<string>;

const HOOK_ANSWER = /\{[\s\S]*\}/;

/** Runs a prompt or agent hook. Only a clear {"ok": false} blocks; anything unclear doesn't. */
async function runPromptHook(hook: HookConfig, payload: HookPayload, evaluate: HookEvaluator | undefined): Promise<HookRunResult> {
  const started = Date.now();
  if (evaluate === undefined) return { status: "error", message: "no model available for this hook" };
  const event = JSON.stringify(stdinPayload(payload));
  const template = hook.prompt ?? "";
  const prompt = template.includes("$ARGUMENTS") ? template.split("$ARGUMENTS").join(event) : template + "\n\nEvent:\n" + event;
  try {
    const reply = await evaluate({
      prompt,
      agent: hook.agent === true,
      ...(hook.model !== undefined ? { model: hook.model } : {}),
      signal: AbortSignal.timeout(hook.timeout * 1000),
    });
    const parsed = JSON.parse(HOOK_ANSWER.exec(reply)?.[0] ?? "") as { ok?: unknown; reason?: unknown };
    if (parsed.ok === false) {
      return { status: "block", reason: typeof parsed.reason === "string" ? parsed.reason : "A hook's check did not pass", durationMs: Date.now() - started };
    }
    return { status: "ok", output: {}, durationMs: Date.now() - started };
  } catch (e) {
    return (e as Error).name === "TimeoutError"
      ? { status: "timeout", durationMs: Date.now() - started }
      : { status: "error", message: "prompt hook failed: " + (e as Error).message };
  }
}

const SECRET_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}/gi,
];

/** Masks secret-shaped strings in everything sent to a hook's web address. */
export function redactHookPayload<T>(value: T): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const re of SECRET_SHAPES) out = out.replace(re, (m, k?: string, sep?: string) => (typeof k === "string" && typeof sep === "string" ? k + sep + "[redacted]" : "[redacted]"));
    return out as T;
  }
  if (Array.isArray(value)) return value.map((v) => redactHookPayload(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactHookPayload(v);
    return out as T;
  }
  return value;
}

/** Loopback is the normal home of a local hook server; everything else must be public unless the hook says otherwise. */
function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost") return true;
  if (net.isIPv4(h)) return h.startsWith("127.");
  return h === "::1";
}

/** Policy for a hook's web address: http(s) only, loopback allowed, private/link-local ranges refused unless `allowPrivate`. */
export async function assertHookUrlAllowed(rawUrl: string, allowPrivate = false): Promise<void> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new SsrfError("Invalid hook URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SsrfError("Hook URLs must be http or https");
  if (url.username !== "" || url.password !== "") throw new SsrfError("Hook URLs with embedded credentials are refused");
  if (isLoopbackHost(url.hostname) || allowPrivate) return;
  await assertPublicUrl(rawUrl);
}

/** Runs hooks and kills the whole process tree on timeout. */
export async function runHook(hook: HookConfig, payload: HookPayload, ctx: HookRunContext, evaluate?: HookEvaluator): Promise<HookRunResult> {
  const started = Date.now();
  if (hook.prompt !== undefined) return runPromptHook(hook, payload, evaluate);
  if (hook.url !== undefined) {
    try {
      await assertHookUrlAllowed(hook.url, (hook as { allowPrivate?: boolean }).allowPrivate === true);
      const res = await fetch(hook.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(redactHookPayload(stdinPayload(payload))),
        redirect: "manual", // a redirect could point past the check above
        signal: AbortSignal.timeout(hook.timeout * 1000),
      });
      if (!res.ok) return { status: "error", message: "http hook returned " + res.status };
      return { status: "ok", output: parseHookStdout(await res.text()), durationMs: Date.now() - started };
    } catch (e) {
      return (e as Error).name === "TimeoutError"
        ? { status: "timeout", durationMs: Date.now() - started }
        : { status: "error", message: e instanceof SsrfError ? "http hook refused: " + e.message : "http hook failed: " + (e as Error).message };
    }
  }
  const isWindows = os.platform() === "win32";
  const timeoutMs = hook.timeout * 1000;

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(hook.command, hook.args ?? [], {
      cwd: path.resolve(ctx.cwd),
      env: {
        ...(strippedEnv()),
        HARNESS_PROJECT_DIR: path.resolve(ctx.cwd),
        HARNESS_SESSION_ID: ctx.sessionId,
        CLAUDE_PROJECT_DIR: path.resolve(ctx.cwd),
        ...(hook.pluginRoot !== undefined ? { CLAUDE_PLUGIN_ROOT: hook.pluginRoot } : {}),
        ...(hook.env ?? {}),
      },
      windowsHide: true,
      // shell-line hooks, and .cmd/.bat shims, need a shell; plain binaries work either way
      shell: hook.shell === true || (isWindows && /\.(cmd|bat)$/i.test(hook.command)),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    return { status: "error", message: (e as Error).message };
  }

  const stdinJson = JSON.stringify(stdinPayload(payload));
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (c: Buffer) => (stdout += c.toString("utf-8")));
  child.stderr?.on("data", (c: Buffer) => (stderr += c.toString("utf-8")));
  child.stdin?.on("error", () => { /* EPIPE when the hook closes early */ });
  child.stdin?.write(stdinJson);
  child.stdin?.end();

  const killTree = () => {
    try {
      if (isWindows) {
        spawn("taskkill", ["/T", "/F", "/PID", String(child.pid ?? -1)], { windowsHide: true });
      } else if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    } catch { /* already gone */ }
  };

  const code = await new Promise<number | null>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        killTree();
        resolve(null); // timeout sentinel
      }
    }, timeoutMs);
    child.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(Number.NaN); // spawn error sentinel
      }
      void err;
    });
    child.on("close", (c) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(c ?? -1);
      }
    });
  });

  const durationMs = Date.now() - started;
  if (Number.isNaN(code)) return { status: "error", message: "hook spawn failed (ENOENT?) " + stderr.trim() };
  if (code === null) return { status: "timeout", durationMs };

  if (code === 0) {
    return { status: "ok", output: parseHookStdout(stdout), durationMs };
  }
  if (code === 2) {
    return { status: "block", reason: stderr.trim() || "hook exit 2 (block)", durationMs };
  }
  return { status: "error", message: "hook exit " + String(code) + ": " + stderr.trim().slice(0, 500) };
}

/** Stripped env (spec 4 #7): no provider secrets/an tokens reach hook processes. */
function strippedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^HARNESS_|CALLER_|API_KEY|_TOKEN$|^ANTHROPIC|^OPENAI|^GEMINI|^ZAI_/i.test(k)) {
      env[k] = v;
    }
  }
  return env;
}

export interface HookRunnerOptions {
  configs: HookConfig[];
  sessionId: string;
  cwd: string;
  /** reported to hooks as permission_mode */
  permissionMode?: string;
  /** reported to hooks as transcript_path */
  transcriptPath?: string;
}

/**
 * Lifecycle helper: run every hook matching an event, in config order.
 * `updatedInput` chains (each PreToolUse hook sees the latest input).
 */
export interface EventHookOutcome {
  blocked: boolean;
  reason?: string;
  updatedInput?: unknown;
  additionalContext: string[];
  /** documented `systemMessage` warnings, for the user */
  systemMessages: string[];
  /** PermissionRequest: the hook's answer, if it gave one */
  permission?: "allow" | "deny";
  /**
   * PreToolUse `permissionDecision` allow/ask. A hook saying "allow" answers the permission
   * question itself, so the user is not asked; "ask" insists that the user is asked even where
   * the mode would decide alone. `deny` arrives as `blocked`, not here.
   */
  permissionDecision?: "allow" | "ask";
}

/** Events whose hooks may answer `decision: "block"` in their output. */
const BLOCKING_EVENTS = new Set<HookEventName>(["PreToolUse", "UserPromptSubmit", "Stop", "SubagentStop", "PermissionRequest"]);

export class HookRunner {
  private evaluate: HookEvaluator | undefined;

  constructor(private opts: HookRunnerOptions) {}

  /** Keeps the permission_mode hooks report current (e.g. after /plan). */
  setPermissionMode(mode: string): void {
    this.opts = { ...this.opts, permissionMode: mode };
  }

  /** Lets prompt and agent hooks ask the session's model. */
  setEvaluator(evaluate: HookEvaluator): void {
    this.evaluate = evaluate;
  }

  /** Swaps the active hooks, e.g. after the user trusts or un-trusts the folder. */
  setConfigs(configs: HookConfig[]): void {
    this.opts = { ...this.opts, configs };
  }

  /** Fire one event; tool events are filtered by matcher. */
  async fire(
    event: HookEventName,
    payload: Omit<HookPayload, "event" | "sessionId" | "cwd" | "timestamp">,
  ): Promise<EventHookOutcome> {
    const out: EventHookOutcome = { blocked: false, additionalContext: [], systemMessages: [] };
    let toolInput = payload.tool_input;
    for (const hook of this.opts.configs) {
      if (hook.event !== event) continue;
      if (hook.matcher !== undefined && payload.toolName !== undefined && !hookMatcherMatches(hook.matcher, payload.toolName)) continue;
      const res = await runHook(hook, {
        event,
        sessionId: this.opts.sessionId,
        cwd: this.opts.cwd,
        timestamp: new Date().toISOString(),
        ...(this.opts.permissionMode !== undefined ? { permissionMode: this.opts.permissionMode } : {}),
        ...(this.opts.transcriptPath !== undefined ? { transcriptPath: this.opts.transcriptPath } : {}),
        ...payload,
        ...(toolInput !== undefined ? { tool_input: toolInput } : {}),
      }, { sessionId: this.opts.sessionId, cwd: this.opts.cwd }, this.evaluate);
      if (res.status === "block") {
        out.blocked = true;
        out.reason = res.reason;
        return out; // first explicit block wins
      }
      if (res.status === "ok" && res.output) {
        if (res.output.permission !== undefined && event === "PermissionRequest") out.permission = res.output.permission;
        // PreToolUse allow/ask: one hook's ask cannot be overruled by another hook's allow, so
        // ask is kept once seen and allow only recorded when nothing has asked.
        if (event === "PreToolUse" && res.output.permissionDecision !== undefined) {
          if (res.output.permissionDecision === "ask") out.permissionDecision = "ask";
          else if (out.permissionDecision === undefined) out.permissionDecision = "allow";
        }
        if (event === "PreToolUse" && res.output.updatedInput !== undefined) {
          toolInput = res.output.updatedInput;
        }
        if (res.output.decision === "block" && BLOCKING_EVENTS.has(event)) {
          out.blocked = true;
          out.reason = res.output.reason ?? "hook decision block";
          return out;
        }
        if (res.output.additionalContext) out.additionalContext.push(res.output.additionalContext);
        if (res.output.systemMessage) out.systemMessages.push(res.output.systemMessage);
        if (res.output.reason && event !== "PreToolUse") out.reason = res.output.reason;
      }
      if (res.status === "timeout" || res.status === "error") {
        // non-blocking: recorded as additional context line for visibility
        out.additionalContext.push("[hook " + res.status + " on " + event + "]");
      }
      if (event === "PreToolUse") out.updatedInput = toolInput;
    }
    return out;
  }

  has(event: HookEventName): boolean {
    return this.opts.configs.some((c) => c.event === event);
  }
}

export { HOOK_EVENTS, loadHookConfigs };
