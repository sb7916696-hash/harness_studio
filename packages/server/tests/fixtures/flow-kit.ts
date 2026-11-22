/**
 * The whole-flow kit: builds the harness in-process over an ISOLATED data dir, user home, snapshots dir and
 * workspace, wires stand-in CLI agents (real child processes, tests/fixtures/fake-headless-agent.mjs) into the
 * router, and optionally a routing brain (the fake Gateway, a dead one, a slow one, or a REAL Gateway).
 *
 * Used by tests/flow-*.test.ts, tests/recovery-*.test.ts and scripts/e2e-full-flow.ts. Nothing here reads the
 * user's home, PATH agents or data; the only real network call is the opt-in real-Gateway leg (127.0.0.1:18890).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testRegistry } from "@harness-studio/test-support";
import { VERSION } from "@harness-studio/shared";
import type { BuiltApp } from "../../src/app.js";
import { MemorySecretStore, Vault } from "../../src/vault/vault.js";
import type { Runner } from "../../src/router/transports.js";
import { startFakeGateway, defaultDecide, type FakeGateway, type FakeGatewayOptions } from "../openclaw-fake-gateway.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_HEADLESS_AGENT = path.join(HERE, "fake-headless-agent.mjs");
export const REAL_GATEWAY_URL = "http://127.0.0.1:18890";
/** Where this repo's own dev Gateway keeps its token (the same file scripts/live_brain_check.ts reads). */
export const REAL_GATEWAY_TOKEN_FILE = path.resolve(HERE, "..", "..", "..", "..", ".openclaw-harness-state", ".gateway-token");

export type AgentMode = "write" | "write-then-quota" | "quota" | "auth" | "slow" | "hang" | "escape" | "inject";

export interface AgentSpec {
  id: string;
  name?: string;
  model: string;
  /** Ranking: for a medium prompt "balanced" beats "fast", so the first agent listed as balanced is tried first. */
  tier: "fast" | "balanced" | "strong";
  mode: AgentMode;
  /** Extra environment for the stand-in process (FAKE_AGENT_FILE, FAKE_AGENT_CONTENT, FAKE_AGENT_DELAY_MS ...). */
  env?: Record<string, string>;
}

export type BrainKind = "off" | "fake" | "slow" | "down" | "real";

export interface FlowOptions {
  agents: AgentSpec[];
  brain?: BrainKind;
  /** The fake Gateway's decision function (default: the keyword model of the existing tests). */
  decide?: FakeGatewayOptions["decide"];
  /** Slow brain: how long the Gateway sits on /tools/invoke. */
  brainDelayMs?: number;
  /** Brain deadline in the harness settings. */
  brainTimeoutMs?: number;
  /** Reuse these folders (a restart over the same data). */
  root?: string;
  /** Reuse an already running fake Gateway. */
  gateway?: FakeGateway;
  /** A token to plant as the OpenClaw token (default: the Gateway's). */
  openclawToken?: string;
  /** Called with every log line the server writes. */
  onLog?: (line: string) => void;
  /** vitest: vi.resetModules, so a restart gets a fresh copy of every module-level cache (the outcome ledger cache). */
  resetModules?: () => void;
  /** Per-agent log of every task the stand-in received. */
  agentLog?: string;
  /** Seed the workspace (only on a fresh root). */
  files?: Record<string, string>;
  /** Build the vault yourself (default: memory-backed, never the OS keyring). */
  vault?: (dataDir: string) => Vault;
  /** Called after the data folders exist but BEFORE the app is built (corrupt a file, plant a torn line...). */
  beforeStart?: (dirs: { root: string; dataDir: string; userHome: string; workspace: string }) => void;
}

export interface Flow extends BuiltApp {
  root: string;
  workspace: string;
  dataDir: string;
  userHome: string;
  snapshotsDir: string;
  logs: string[];
  gateway: FakeGateway | null;
  agentLog: string;
  agents: AgentSpec[];
  /** Every response body the helper methods returned (for the secret scan). */
  bodies: string[];
  get<T = unknown>(url: string): Promise<{ status: number; body: T; raw: string }>;
  put<T = unknown>(url: string, payload: unknown): Promise<{ status: number; body: T; raw: string }>;
  post<T = unknown>(url: string, payload: unknown): Promise<{ status: number; body: T; raw: string }>;
  newSession(opts?: { mode?: string; providerId?: string; modelId?: string }): Promise<string>;
  /** Sends a message and waits until the session is idle with an assistant reply. */
  turn(sessionId: string, content: string, timeoutMs?: number): Promise<SessionDetail>;
  stop(): Promise<void>;
  /** Close the app and start another one over the same folders (a "restart" of the server process). */
  restart(over?: Partial<FlowOptions>): Promise<Flow>;
  cleanup(): void;
}

export interface SessionBlock {
  kind: string;
  text?: string;
  toolName?: string;
  isError?: boolean;
  content?: Array<{ text: string }>;
}

export interface SessionDetail {
  id: string;
  busy: boolean;
  messages: Array<{ role: string; blocks: SessionBlock[] }>;
  [k: string]: unknown;
}

export function replyText(d: SessionDetail): string {
  return d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "text").map((b) => b.text ?? "").join("");
}
export function thinkingText(d: SessionDetail): string {
  return d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "thinking" || b.kind === "reasoning").map((b) => b.text ?? "").join("");
}

/** The check the stand-in's work is verified against: hello.txt must hold the word hello. */
export const CHECK_SCRIPT = `import fs from "node:fs";
let text = "";
try { text = fs.readFileSync("hello.txt", "utf8"); } catch { console.error("FAIL: hello.txt is missing"); process.exit(1); }
if (!/hello/i.test(text)) { console.error("FAIL: hello.txt does not contain hello: " + JSON.stringify(text)); process.exit(1); }
console.log("PASS: hello.txt contains hello");
`;

export function makeWorkspace(root: string, files: Record<string, string> = {}): string {
  const dir = path.join(root, "workspace");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Flow workspace\n\nBe terse.\n");
  fs.writeFileSync(path.join(dir, "check.mjs"), CHECK_SCRIPT);
  fs.writeFileSync(path.join(dir, "src", "alpha.ts"), "export function alpha(): number {\n  return 1;\n}\n");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** The harness's own verification step for this kit: run the workspace's check with node. */
export function verifyWorkspace(workspace: string, script = "check.mjs", timeoutMs = 20_000): { ok: boolean; output: string; ms: number } {
  const started = Date.now();
  const r = spawnSync(process.execPath, [script], { cwd: workspace, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  return { ok: r.status === 0, output: ((r.stdout ?? "") + (r.stderr ?? "")).trim(), ms: Date.now() - started };
}

/** A runner that starts the stand-in agent as a real child process: the task on stdin, the answer on stdout. */
export function standInRunner(agents: AgentSpec[], agentLog: string, runCounts: Record<string, number> = {}): Runner {
  return async function* (req) {
    const spec = agents.find((a) => a.id === req.agentId);
    if (spec === undefined) {
      yield { type: "exit", code: 127, stderr: "no stand-in for " + req.agentId };
      return;
    }
    runCounts[spec.id] = (runCounts[spec.id] ?? 0) + 1;
    const child = spawn(process.execPath, [FAKE_HEADLESS_AGENT], {
      cwd: req.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", FAKE_AGENT_MODE: spec.mode, FAKE_AGENT_LOG: agentLog, FAKE_AGENT_TAG: spec.id, ...spec.env },
    });
    const kill = () => child.kill();
    req.signal.addEventListener("abort", kill, { once: true });
    child.stdin.end(req.task);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    let code: number | null = null;
    child.stdout.on("data", (d: Buffer) => { queue.push(d.toString("utf8")); wake?.(); });
    child.on("close", (c) => { code = c; done = true; wake?.(); });
    child.on("error", (e) => { stderr += String(e); done = true; wake?.(); });
    try {
      for (;;) {
        while (queue.length > 0) yield { type: "text", text: queue.shift()! };
        if (done) break;
        await new Promise<void>((r) => { wake = r; });
        wake = null;
      }
      yield { type: "exit", code, stderr };
    } finally {
      req.signal.removeEventListener("abort", kill);
      child.kill();
    }
  };
}

async function loadBuildApp(): Promise<typeof import("../../src/app.js")["buildApp"]> {
  return (await import("../../src/app.js")).buildApp;
}

export async function startFlow(opts: FlowOptions): Promise<Flow> {
  const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "thevel-flow-"));
  const fresh = opts.root === undefined;
  const dataDir = path.join(root, "data");
  const userHome = path.join(root, "home");
  const snapshotsDir = path.join(root, "snapshots");
  const sandboxDir = path.join(root, "sandboxes");
  for (const d of [dataDir, userHome, snapshotsDir, sandboxDir]) fs.mkdirSync(d, { recursive: true });
  const workspace = fresh || !fs.existsSync(path.join(root, "workspace")) ? makeWorkspace(root, opts.files) : path.join(root, "workspace");
  process.env.HARNESS_SNAPSHOT_DIR = snapshotsDir;
  process.env.HARNESS_SANDBOX_DIR = sandboxDir;
  const agentLog = opts.agentLog ?? path.join(root, "agent-tasks.jsonl");
  const logs: string[] = [];
  const bodies: string[] = [];

  opts.resetModules?.();
  const buildApp = await loadBuildApp();
  opts.beforeStart?.({ root, dataDir, userHome, workspace });
  const vault = opts.vault?.(dataDir) ?? new Vault({ dataDir, keyring: new MemorySecretStore("os-keyring"), fileStore: null });
  const { app, ctx } = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: 0,
    version: VERSION,
    vault,
    registry: testRegistry(),
    dbPath: path.join(dataDir, "harness.db"),
    dataDir,
    userHome,
    heartbeatMs: 0,
    log: (level, message) => {
      const line = level + ": " + message;
      logs.push(line);
      opts.onLog?.(line);
    },
  });
  await app.ready();

  const brain = opts.brain ?? "off";
  let gateway: FakeGateway | null = opts.gateway ?? null;
  let token = opts.openclawToken;
  let baseUrl = "http://127.0.0.1:1";
  if (brain === "fake" || brain === "slow") {
    gateway ??= await startFakeGateway({
      ...(opts.decide !== undefined ? { decide: opts.decide } : { decide: defaultDecide }),
      ...(brain === "slow" ? { invokeDelayMs: opts.brainDelayMs ?? 5_000 } : {}),
      ...(token !== undefined ? { token } : {}),
    });
    baseUrl = gateway.url;
    token ??= gateway.token;
  } else if (brain === "real") {
    baseUrl = REAL_GATEWAY_URL;
    token ??= fs.readFileSync(REAL_GATEWAY_TOKEN_FILE, "utf8").trim();
  } else if (brain === "down") {
    token ??= "down-gateway-token-0123456789";
  }

  const flow: Flow = {
    app, ctx, root, workspace, dataDir, userHome, snapshotsDir, logs, gateway, agentLog, agents: opts.agents, bodies,
    async get(url) { return call("GET", url); },
    async put(url, payload) { return call("PUT", url, payload); },
    async post(url, payload) { return call("POST", url, payload); },
    async newSession(o = {}) {
      const r = await call<{ id: string }>("POST", "/api/sessions", { workspacePath: workspace, providerId: o.providerId ?? "router", modelId: o.modelId ?? "auto", mode: o.mode ?? "bypass" });
      if (r.status !== 201) throw new Error("session create failed: " + r.status + " " + r.raw);
      return r.body.id;
    },
    async turn(sessionId, content, timeoutMs = 60_000) {
      const sent = await call("POST", "/api/sessions/" + sessionId + "/messages", { content });
      if (sent.status !== 202) throw new Error("message refused: " + sent.status + " " + sent.raw);
      return waitIdle(sessionId, timeoutMs);
    },
    async stop() { await app.close(); },
    async restart(over = {}) {
      await app.close();
      return startFlow({ ...opts, beforeStart: undefined, ...over, root, gateway: over.gateway ?? gateway ?? undefined } as FlowOptions);
    },
    cleanup() {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    },
  };

  async function call<T = unknown>(method: "GET" | "PUT" | "POST", url: string, payload?: unknown): Promise<{ status: number; body: T; raw: string }> {
    const r = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    bodies.push(r.body);
    let body: unknown = r.body;
    try { body = JSON.parse(r.body); } catch { /* text */ }
    return { status: r.statusCode, body: body as T, raw: r.body };
  }

  async function waitIdle(sessionId: string, timeoutMs: number): Promise<SessionDetail> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const d = (await call<SessionDetail>("GET", "/api/sessions/" + sessionId)).body;
      if (!d.busy && d.messages.some((m) => m.role === "assistant")) return d;
      if (Date.now() > deadline) throw new Error("timed out waiting for the turn; last reply: " + replyText(d).slice(-300));
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // ---- the stand-in agents, as the router sees installed ones ----
  const router = ctx.router as unknown as { hooks: Record<string, unknown> };
  router.hooks.agents = async () => opts.agents.map((a) => ({ id: a.id, name: a.name ?? a.id, path: "x", acp: false, ready: true }));
  const pool = ctx.modelPool as unknown as { hooks: Record<string, unknown> };
  pool.hooks.locate = async () => "C:/fake.exe";
  pool.hooks.version = async () => "1";
  pool.hooks.list = async (agentId: string) => {
    const a = opts.agents.find((x) => x.id === agentId);
    return a === undefined ? [] : [{ agentId, modelId: a.model, label: a.model, access: "login", tier: a.tier, quotaGroup: agentId + ":g", contextWindow: null, tools: true, reasoning: null, released: null }];
  };
  ctx.modelPool.setBudget({ autoVerify: false });
  await ctx.modelPool.refresh(opts.agents.map((a) => a.id));
  for (const a of opts.agents) {
    const way = { id: "--mode plan · <tool_call> text · prompt on stdin", args: ["-p", "{prompt}", "--mode", "plan"], inline: true, structured: false };
    ctx.connections.set({ agentId: a.id, name: a.name ?? a.id, agentVersion: "1", state: "connected", transport: "CLI-HEADLESS", way, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: Date.now() });
  }
  ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false });
  flowRunCounts[root] = {};
  ctx.modelRouter.setCliRunner(standInRunner(opts.agents, agentLog, flowRunCounts[root]));

  // ---- the brain, through the harness's own settings API (the token goes to the vault, never into a file) ----
  if (brain !== "off") {
    const put = await call("PUT", "/api/openclaw", { enabled: true, useBrain: true, baseUrl, timeoutMs: opts.brainTimeoutMs ?? (brain === "real" ? 45_000 : 4_000), token });
    if (put.status !== 200) throw new Error("openclaw settings refused: " + put.raw);
  }
  return flow;
}

/** How many times each stand-in was started, per flow root. */
export const flowRunCounts: Record<string, Record<string, number>> = {};

export function runCountsOf(flow: Flow): Record<string, number> {
  return flowRunCounts[flow.root] ?? {};
}

/** Every task the stand-ins were handed, in order. */
export function agentTasks(flow: Flow): Array<{ pid: number; mode: string; tag: string; task: string }> {
  try {
    return fs.readFileSync(flow.agentLog, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as { pid: number; mode: string; tag: string; task: string });
  } catch {
    return [];
  }
}

/** Records the harness's verification verdict as an outcome (POST /api/outcomes), the way the product's API takes it. */
export async function recordVerdict(flow: Flow, picked: { app: string; model: string; via?: string }, verdict: { ok: boolean }, level: "easy" | "medium" | "hard" = "medium") {
  return flow.post<{ outcome: { id: string; result: string; errorClass: string } }>("/api/outcomes", {
    app: picked.app, model: picked.model, via: picked.via ?? "headless", intent: "implement", level,
    result: verdict.ok ? "pass" : "fail", ...(verdict.ok ? {} : { errorClass: "verify-failed" }), durationMs: 1,
  });
}

/** Who answered the last routed prompt, from the router's own decision record. */
export function lastDecision(flow: Flow): { picked: string | null; rating: { level: string }; tried: Array<{ key: string; transport: string | null; result: string; detail: string }> } | undefined {
  const d = flow.ctx.router.decisions.at(-1);
  return d === undefined ? undefined : { picked: d.picked, rating: d.rating, tried: d.tried };
}

/** True when a Gateway answers /healthz on the real address. */
export async function realGatewayUp(): Promise<boolean> {
  try {
    const r = await fetch(REAL_GATEWAY_URL + "/healthz", { signal: AbortSignal.timeout(2_000) });
    return r.ok && fs.existsSync(REAL_GATEWAY_TOKEN_FILE);
  } catch {
    return false;
  }
}
