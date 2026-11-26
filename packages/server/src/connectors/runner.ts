/**
 * Executes planned ways and falls back down the plan. Handles acp, http-api, headless-* and pty here; desktop
 * mechanisms are executed by the product's own drivers (UIA/CDP) and reported "not-applicable" by this runner.
 * Outcomes are classified honestly: needs-login / needs-payment / needs-approval are never "failed".
 */
import net from "node:net";
import type { Invocation } from "./capabilities.js";
import { COOKBOOK } from "./cookbook.js";
import { isCmdSafeArg } from "./deps.js";
import type { PlannedWay, ConnectionPlan } from "./planner.js";
import { OUTCOME_STOPS } from "./planner.js";
import { identifyHttp } from "./probes/http.js";
import { argsOf, commandOf } from "./probes/basics.js";
import { recordFailure, recordSuccess, type ConnectorProfile } from "./profile.js";
import { classifyFailureText, extractAnswer, stripAnsi, LOGIN_RE, PAYMENT_RE, APPROVAL_RE } from "./text.js";
import type { ConnectorDeps, LineSession, MechanismId, Outcome, ResolvedTarget } from "./types.js";

export interface RunContext {
  prompt: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Added after each invocation's own arguments (e.g. endpoint-injection flags). */
  extraArgs?: string[];
  /** A token the answer must contain (the prompt asks the model to echo it). */
  expect?: string;
  timeoutMs: number;
  /** The user's explicit consent to approval flags above `low` (medium and high). Never set by the runner itself. */
  consentHighRiskApproval?: boolean;
  /** `cwd` is inside the harness-owned run sandbox: only then is a `low` risk approval flag applied without consent. */
  sandboxed?: boolean;
}

const RISK_ORDER = { low: 0, medium: 1, high: 2 } as const;

/**
 * The approval flag this run may apply when the program asks for approval, or why none (security plan F8). `low` only inside the
 * run sandbox; `medium` and `high` only with the user's consent. The router path has its own gate (router/approval-gate.ts, which
 * adds wayMayAct and the user's file-access policy); this runner never decides on its own to switch approvals off.
 */
export function approvalFlagFor(options: readonly { flag: string; value?: string; risk: "low" | "medium" | "high" }[], ctx: Pick<RunContext, "sandboxed" | "consentHighRiskApproval">): { args: string[] } | { why: string } {
  const opt = [...options].sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk])[0];
  if (opt === undefined) return { why: "no approval flag in help" };
  if (opt.risk === "low" ? ctx.sandboxed !== true && ctx.consentHighRiskApproval !== true : ctx.consentHighRiskApproval !== true) {
    return { why: "approval flag " + opt.flag + " (" + opt.risk + " risk) not applied: " + (opt.risk === "low" ? "the run is not inside the run sandbox" : "the user has not consented") };
  }
  return { args: opt.value !== undefined ? [opt.flag, opt.value] : [opt.flag] };
}

export interface WayResult {
  outcome: Outcome;
  text: string;
  ms: number;
  detail: string;
  approvalArgs: string[];
}

export interface Attempt extends WayResult {
  wayId: string;
  mechanism: MechanismId;
}

export interface PlanRun {
  outcome: Outcome;
  text: string;
  wayId: string | null;
  mechanism: MechanismId | null;
  attempts: Attempt[];
  profile: ConnectorProfile | null;
}

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

const fill = (args: string[], vars: Record<string, string>): string[] => args.map((a) => a.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? ""));

function classify(res: { stdout: string; stderr: string; code: number | null; timedOut: boolean }, parser: Invocation["parser"], expect: string | undefined): { outcome: Outcome; text: string; detail: string } {
  if (res.timedOut) return { outcome: "timeout", text: "", detail: "no end within the time box (killed with its children)" };
  const text = extractAnswer(res.stdout, parser);
  const all = res.stdout + "\n" + res.stderr;
  if (res.code === 0 && text !== "" && expect !== undefined && text.includes(expect)) return { outcome: "ok", text, detail: "exit 0, token found" };
  const cls = classifyFailureText(all);
  if (res.code === 0 && text !== "" && expect === undefined && cls === "failed") return { outcome: "ok", text, detail: "exit 0" };
  if (cls !== "failed") return { outcome: cls, text, detail: stripAnsi(all).trim().split(/\r?\n/)[0]?.slice(0, 160) ?? "" };
  return { outcome: "failed", text, detail: "exit " + String(res.code) + ": " + stripAnsi(res.stderr || res.stdout).trim().slice(0, 160) };
}

async function runHeadless(t: ResolvedTarget, inv: Invocation, ctx: RunContext, deps: ConnectorDeps, approval: string[]): Promise<WayResult> {
  const started = deps.now();
  let prompt = ctx.prompt;
  const notes: string[] = [];
  if (t.kind === "cmd-shim" && !isCmdSafeArg(prompt)) {
    prompt = prompt.replace(/[\r\n%^&|<>"!]+/g, " ").trim();
    notes.push("prompt sanitised for cmd.exe");
  }
  const args = [...fill(inv.args, { prompt }), ...approval, ...(ctx.extraArgs ?? [])];
  // Every argument, not only the prompt, must be safe for cmd.exe when a .cmd shim reads the command line (security plan F9).
  const unsafe = t.kind === "cmd-shim" ? args.find((a) => !isCmdSafeArg(a)) : undefined;
  if (unsafe !== undefined) return { outcome: "failed", text: "", ms: deps.now() - started, detail: "refused: an argument has cmd.exe metacharacters (" + JSON.stringify(unsafe.slice(0, 40)) + ")", approvalArgs: approval };
  const res = await deps.exec(commandOf(t), argsOf(t, args), { timeoutMs: ctx.timeoutMs, stdin: "close", ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}), ...(ctx.env !== undefined ? { env: ctx.env } : {}) });
  if (res.spawnError !== undefined) return { outcome: "failed", text: "", ms: res.ms, detail: "could not start: " + res.spawnError, approvalArgs: approval };
  const c = classify(res, inv.parser, ctx.expect);
  return { ...c, detail: [c.detail, ...notes].join("; "), ms: deps.now() - started, approvalArgs: approval };
}

async function runAcp(t: ResolvedTarget, inv: Invocation, ctx: RunContext, deps: ConnectorDeps): Promise<WayResult> {
  const started = deps.now();
  const done = (outcome: Outcome, text: string, detail: string): WayResult => ({ outcome, text, ms: deps.now() - started, detail, approvalArgs: [] });
  const s = deps.session(commandOf(t), argsOf(t, [...inv.args, ...(ctx.extraArgs ?? [])]), { ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}), ...(ctx.env !== undefined ? { env: ctx.env } : {}) });
  if (s === null) return done("failed", "", "could not start");
  const rpc = async (id: number, method: string, params: unknown, ms: number): Promise<{ result?: Record<string, unknown>; error?: { code?: number; message?: string } } | null> => {
    s.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const line = await s.waitFor((l) => {
      if (!l.trim().startsWith("{")) return false;
      try {
        const m = JSON.parse(l) as { id?: number; method?: string };
        if (m.method === "session/request_permission" && m.id !== undefined) {
          // Unattended: refuse. The harness's own permission policy decides for real runs.
          s.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } }) + "\n");
          return false;
        }
        return m.id === id && m.method === undefined;
      } catch {
        return false;
      }
    }, ms);
    return line === null ? null : (JSON.parse(line) as { result?: Record<string, unknown>; error?: { code?: number; message?: string } });
  };
  try {
    const init = await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "harness-connector", version: "0.0.0" } }, Math.min(ctx.timeoutMs, 8000));
    if (init === null) return done(s.exited() ? "failed" : "timeout", "", "no initialize answer: " + s.stderr().slice(0, 120));
    if (init.error !== undefined) return done(classifyFailureText(JSON.stringify(init.error)), "", "initialize error " + JSON.stringify(init.error).slice(0, 120));
    const sn = await rpc(2, "session/new", { cwd: ctx.cwd ?? process.cwd(), mcpServers: [] }, Math.min(ctx.timeoutMs, 8000));
    if (sn === null) return done("timeout", "", "no session/new answer");
    if (sn.error !== undefined) return done(classifyFailureText(JSON.stringify(sn.error)), "", "session/new error " + JSON.stringify(sn.error).slice(0, 120));
    const sessionId = String(sn.result?.["sessionId"] ?? "");
    const pr = await rpc(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: ctx.prompt }] }, ctx.timeoutMs);
    if (pr === null) return done("timeout", "", "no session/prompt answer");
    if (pr.error !== undefined) return done(classifyFailureText(JSON.stringify(pr.error)), "", "session/prompt error " + JSON.stringify(pr.error).slice(0, 120));
    let text = "";
    let reasoning = "";
    for (const l of s.lines()) {
      try {
        const m = JSON.parse(l) as { method?: string; params?: { update?: { sessionUpdate?: string; content?: { text?: string; reasoning?: string } } } };
        if (m.method === "session/update") {
          const u = m.params?.update;
          if (u?.sessionUpdate === "agent_message_chunk") {
            text += u.content?.text ?? "";
          } else if (u?.sessionUpdate === "agent_thought_chunk" || u?.sessionUpdate === "agent_reasoning_chunk" || u?.sessionUpdate === "reasoning_chunk") {
            reasoning += u.content?.text ?? u.content?.reasoning ?? "";
          }
        }
      } catch {
        /* skip */
      }
    }
    if (text === "" && reasoning !== "") text = reasoning;
    if (text === "") return done("failed", "", "stopReason " + String(pr.result?.["stopReason"]) + " but no message text");
    if (ctx.expect !== undefined && !text.includes(ctx.expect)) return done("failed", text, "answer lacks the token");
    return done("ok", text, "stopReason " + String(pr.result?.["stopReason"]));
  } finally {
    await s.kill();
  }
}

/** A started local server of a CLI, identified as OpenAI-compatible. `stop` ends it with its children. */
export interface HttpServerHandle {
  root: string;
  model: string;
  session: LineSession;
  stop(): Promise<void>;
}

/** Starts a CLI's local server on a free port and waits until it answers; the failure side carries the honest result. */
export async function startHttpServer(t: ResolvedTarget, inv: Invocation, ctx: RunContext, deps: ConnectorDeps): Promise<{ server: HttpServerHandle } | { fail: WayResult }> {
  const started = deps.now();
  const fail = (outcome: Outcome, detail: string): { fail: WayResult } => ({ fail: { outcome, text: "", ms: deps.now() - started, detail, approvalArgs: [] } });
  const port = await pickFreePort();
  const s = deps.session(commandOf(t), argsOf(t, [...fill(inv.args, { port: String(port) }), ...(ctx.extraArgs ?? [])]), { ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}), ...(ctx.env !== undefined ? { env: ctx.env } : {}) });
  if (s === null) return fail("failed", "could not start");
  const stop = () => s.kill();
  try {
    const urlRe = new RegExp(COOKBOOK.http.urlRegex);
    const line = await s.waitFor((l) => urlRe.test(l), Math.min(ctx.timeoutMs, 8000));
    const base = line !== null ? (/https?:\/\/[^\s"']+/.exec(line)?.[0] ?? "http://127.0.0.1:" + port) : "http://127.0.0.1:" + port;
    const root = base.replace(/\/v1\/?$/, "").replace(/\/$/, "");
    let id = await identifyHttp(root, deps, 1000);
    for (let i = 0; i < 20 && !id.reachable; i++) {
      await deps.sleep(150);
      id = await identifyHttp(root, deps, 1000);
    }
    if (!id.reachable) {
      const r = fail(s.exited() ? "failed" : "timeout", "server never answered on " + root + ": " + s.stderr().slice(0, 100));
      await stop();
      return r;
    }
    if (id.kind !== "openai-compat") {
      await stop();
      return fail("failed", "server speaks '" + id.kind + "', not OpenAI-compatible (needs its own adapter)");
    }
    return { server: { root, model: id.models[0] ?? "default", session: s, stop } };
  } catch (e) {
    await stop();
    return fail("failed", (e as Error).message);
  }
}

/** One chat completion against a started server. */
export async function askHttpServer(server: Pick<HttpServerHandle, "root" | "model">, prompt: string, timeoutMs: number, expect: string | undefined, deps: ConnectorDeps): Promise<WayResult> {
  const started = deps.now();
  const done = (outcome: Outcome, text: string, detail: string): WayResult => ({ outcome, text, ms: deps.now() - started, detail, approvalArgs: [] });
  const r = await deps.http("POST", server.root + "/v1/chat/completions", timeoutMs, JSON.stringify({ model: server.model, messages: [{ role: "user", content: prompt }] }));
  if (r === null) return done("timeout", "", "no completion answer");
  if (r.status === 401 || r.status === 403) return done("needs-login", "", "HTTP " + r.status);
  if (r.status === 402) return done("needs-payment", "", "HTTP 402");
  let text = "";
  try {
    text = (JSON.parse(r.body) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content ?? "";
  } catch {
    /* not json */
  }
  if (r.status !== 200 || text === "") return done(classifyFailureText(r.body), text, "HTTP " + r.status + ": " + r.body.slice(0, 120));
  if (expect !== undefined && !text.includes(expect)) return done("failed", text, "answer lacks the token");
  return done("ok", text, "OpenAI-compatible server on " + server.root + " answered");
}

async function runHttp(t: ResolvedTarget, inv: Invocation, ctx: RunContext, deps: ConnectorDeps): Promise<WayResult> {
  const started = deps.now();
  const s = await startHttpServer(t, inv, ctx, deps);
  if ("fail" in s) return s.fail;
  try {
    const r = await askHttpServer(s.server, ctx.prompt, ctx.timeoutMs, ctx.expect, deps);
    return { ...r, ms: deps.now() - started };
  } finally {
    await s.server.stop();
  }
}

/**
 * Terminal semantics for captured raw output: apply carriage-return overwrites per line, strip escapes, and drop trailing
 * blank space. The last part matters on Windows: ConPTY repaints the whole screen, so a prompt arrives as ">" followed by an
 * erase-line + newline for every remaining row (and its trailing space is lost); a prompt regex anchored at the end only works
 * after the trailing blank rows are removed.
 */
export function renderTerminal(raw: string): string {
  return stripAnsi(
    raw
      .split("\n")
      .map((l) => {
        const parts = l.replace(/\r+$/, "").split("\r");
        return parts[parts.length - 1] ?? "";
      })
      .join("\n"),
  ).replace(/\s+$/, "");
}

async function runPty(t: ResolvedTarget, way: PlannedWay, ctx: RunContext, deps: ConnectorDeps): Promise<WayResult> {
  const started = deps.now();
  const done = (outcome: Outcome, text: string, detail: string): WayResult => ({ outcome, text, ms: deps.now() - started, detail, approvalArgs: [] });
  const p = await deps.pty(commandOf(t), argsOf(t, ctx.extraArgs ?? []), { ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}), ...(ctx.env !== undefined ? { env: ctx.env } : {}) });
  if (p === null) return done("failed", "", "no pseudo-terminal available");
  let raw = "";
  let last = deps.now();
  let exited = false;
  p.onData((d) => {
    raw += d;
    last = deps.now();
  });
  p.onExit(() => {
    exited = true;
  });
  const promptSrc = (way.data["promptRegex"] as string | null | undefined) ?? null;
  const prompts = (promptSrc !== null ? [promptSrc] : COOKBOOK.repl.promptRegexes).map((r) => new RegExp(r));
  const bracketed = way.data["bracketedPaste"] === true;
  const atPrompt = (from: number) => prompts.some((r) => r.test(renderTerminal(raw.slice(from))));
  const waitQuiet = async (from: number, needPrompt: boolean, ms: number): Promise<boolean> => {
    const end = deps.now() + ms;
    while (deps.now() < end && !exited) {
      await deps.sleep(60);
      const quiet = deps.now() - last;
      if (renderTerminal(raw.slice(from)).trim() === "") continue;
      if (needPrompt ? atPrompt(from) && quiet >= 350 : quiet >= 900) return true;
    }
    return false;
  };
  try {
    if (!(await waitQuiet(0, true, Math.min(ctx.timeoutMs, 15000)))) return done(exited ? "failed" : "timeout", "", "never reached a prompt: " + renderTerminal(raw).trim().slice(0, 100));
    const startText = renderTerminal(raw);
    if (LOGIN_RE.test(startText) && !/>\s*$/.test("")) {
      if (!atPrompt(0) || LOGIN_RE.test(startText.split("\n").slice(0, 3).join("\n"))) return done("needs-login", "", startText.trim().slice(0, 120));
    }
    const mark = raw.length;
    const oneLine = ctx.prompt.replace(/\s*\n+\s*/g, " ");
    if (bracketed) {
      p.write("\u001b[200~" + oneLine + "\u001b[201~");
      await deps.sleep(80);
      p.write("\r");
    } else p.write(oneLine + "\r");
    last = deps.now();
    await deps.sleep(250);
    const settled = await waitQuiet(mark, true, ctx.timeoutMs);
    const body = renderTerminal(raw.slice(mark));
    const text = body
      .split("\n")
      .map((l) => l.replace(/[⠀-⣿]/g, "").trim())
      .filter((l) => l !== "" && !prompts.some((r) => r.test(l)) && l.replace(/^[>❯›\s]+/, "") !== oneLine)
      .join("\n");
    if (!settled) return done(exited ? "failed" : "timeout", text, "reply never settled");
    const cls = classifyFailureText(text);
    if (ctx.expect !== undefined && text.includes(ctx.expect)) return done("ok", text, "reply contained the token (PTY)");
    if (cls !== "failed") return done(cls, text, text.slice(0, 120));
    if (ctx.expect === undefined && text !== "") return done("ok", text, "reply read (PTY)");
    return done("failed", text, "reply lacks the token");
  } finally {
    // Ask the program to end itself first and only kill what is still alive (killing a process that just ended makes node-pty's helper print an error).
    p.write("\u0004");
    for (let i = 0; i < 20 && !exited; i++) await deps.sleep(50);
    p.kill();
  }
}

export async function executeWay(t: ResolvedTarget, way: PlannedWay, ctx: RunContext, deps: ConnectorDeps): Promise<WayResult> {
  const na = (detail: string): WayResult => ({ outcome: "not-applicable", text: "", ms: 0, detail, approvalArgs: [] });
  const inv = way.invocation;
  switch (way.mechanism) {
    case "acp":
      return inv === null ? na("no invocation") : runAcp(t, inv, ctx, deps);
    case "http-api":
      return inv === null ? na("no invocation") : runHttp(t, inv, ctx, deps);
    case "headless-structured":
    case "headless-text": {
      if (inv === null) return na("no invocation");
      let r = await runHeadless(t, inv, ctx, deps, []);
      if (r.outcome === "needs-approval") {
        const gate = approvalFlagFor(inv.approval, ctx);
        if ("why" in gate) return { ...r, detail: r.detail + "; " + gate.why };
        r = await runHeadless(t, inv, ctx, deps, gate.args);
      }
      return r;
    }
    case "pty":
      return runPty(t, way, ctx, deps);
    case "mcp-worker":
      return na("MCP server mode provides tools, it does not answer prompts");
    default:
      return na("driven by the product's desktop/browser drivers, not by this runner");
  }
}

/** Tries the plan's ways in order. Stops at ok, needs-login or needs-payment; falls back on failed/timeout/needs-approval. */
export async function runPlan(t: ResolvedTarget, plan: ConnectionPlan, ctx: RunContext, deps: ConnectorDeps, profile: ConnectorProfile | null = null, maxAttempts = 6): Promise<PlanRun> {
  const attempts: Attempt[] = [];
  let prof = profile;
  for (const w of plan.ways) {
    if (attempts.length >= maxAttempts) break;
    if (!w.implemented) {
      attempts.push({ wayId: w.id, mechanism: w.mechanism, outcome: "not-applicable", text: "", ms: 0, detail: "not implemented in the product yet", approvalArgs: [] });
      continue;
    }
    const r = await executeWay(t, w, ctx, deps);
    attempts.push({ wayId: w.id, mechanism: w.mechanism, ...r });
    if (r.outcome === "not-applicable") continue;
    if (r.outcome === "ok") {
      if (prof !== null) prof = recordSuccess(prof, w.id, r.ms, deps.now());
      return { outcome: "ok", text: r.text, wayId: w.id, mechanism: w.mechanism, attempts, profile: prof };
    }
    if (prof !== null) prof = recordFailure(prof, w.id, r.outcome, deps.now());
    if (OUTCOME_STOPS.has(r.outcome)) return { outcome: r.outcome, text: r.text, wayId: w.id, mechanism: w.mechanism, attempts, profile: prof };
  }
  const real = attempts.filter((a) => a.outcome !== "not-applicable");
  const final: Outcome = real.length === 0 ? "not-applicable" : (real[real.length - 1]?.outcome ?? "failed");
  return { outcome: final, text: "", wayId: null, mechanism: null, attempts, profile: prof };
}

export { LOGIN_RE, PAYMENT_RE, APPROVAL_RE };
