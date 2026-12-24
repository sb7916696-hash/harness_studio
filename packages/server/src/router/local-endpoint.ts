/**
 * Pointing a CLI agent at a local OpenAI-compatible endpoint (the free local models) with the connector layer's endpoint injection.
 *
 *  - the flags, variables and config come only from the CLI's own help text (connectors/endpoint-injection.ts);
 *  - generated files are written ONLY inside the given harness sandbox directory (a path that escapes it is refused, never written);
 *  - `env` and `args` are merged into the run (`RunContext.env` / `extraArgs`);
 *  - "uses the local model" is claimed ONLY when the endpoint's own request counter moved during the run. Setting variables is not proof:
 *    a CLI may ignore them (conventional variables are low confidence by design).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deriveEndpointInjection, discoverCli, runPlan, type ConnectorDeps, type InjectionPlan, type PlanRun, type RunContext, type Target } from "../connectors/index.js";

export interface LocalEndpoint {
  /** e.g. http://127.0.0.1:11434/v1 */
  baseUrl: string;
  model?: string;
  apiKey?: string;
  /** How many requests the endpoint has served so far (its own counter). */
  hits: () => number | Promise<number>;
}

export interface PreparedInjection {
  plan: InjectionPlan;
  written: string[];
  /** Files the plan wanted outside the sandbox: not written. */
  refused: string[];
}

const inside = (root: string, file: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** The injection for a CLI's help text; its files are written inside `sandboxDir` only. */
export function prepareInjection(help: string, ep: Pick<LocalEndpoint, "baseUrl" | "model" | "apiKey">, sandboxDir: string): PreparedInjection {
  const plan = deriveEndpointInjection({ help, baseUrl: ep.baseUrl, sandboxDir: sandboxDir.replace(/\\/g, "/"), ...(ep.model !== undefined ? { model: ep.model } : {}), ...(ep.apiKey !== undefined ? { apiKey: ep.apiKey } : {}) });
  const written: string[] = [];
  const refused: string[] = [];
  for (const f of plan.files) {
    if (!inside(sandboxDir, f.path)) {
      refused.push(f.path);
      continue;
    }
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content);
    written.push(f.path);
  }
  return { plan, written, refused };
}

export interface LocalRun {
  run: PlanRun;
  injection: InjectionPlan;
  /** true only when the endpoint's counter moved during the run. */
  usesLocalModel: boolean;
  hitsBefore: number;
  hitsAfter: number;
  note: string;
}

/** Probes the CLI, injects the endpoint, runs the plan, and says honestly whether the local endpoint was really used. */
export async function runWithLocalEndpoint(target: Target, deps: ConnectorDeps, ep: LocalEndpoint, sandboxDir: string, ctx: Omit<RunContext, "env" | "extraArgs"> & { env?: Record<string, string> }): Promise<LocalRun> {
  const d = await discoverCli(target, deps, null, { pty: "never" });
  const help = [d.evidence.basics?.help ?? "", ...Object.values(d.evidence.basics?.subHelpText ?? {})].join("\n");
  const prep = prepareInjection(help, ep, sandboxDir);
  const hitsBefore = await ep.hits();
  const run = await runPlan(d.evidence.target, d.plan, { ...ctx, env: { ...(ctx.env ?? {}), ...prep.plan.env }, extraArgs: prep.plan.args }, deps, d.profile);
  const hitsAfter = await ep.hits();
  const moved = hitsAfter > hitsBefore;
  const note = moved
    ? "the local endpoint served " + (hitsAfter - hitsBefore) + " request(s) during the run (" + prep.plan.via + ", " + prep.plan.confidence + ")"
    : "the local endpoint's counter did not move: NOT claimed as using the local model" + (prep.plan.confidence === "conventional" ? " (only conventional variables could be set)" : "");
  return { run, injection: prep.plan, usesLocalModel: moved, hitsBefore, hitsAfter, note };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Choosing the concrete local endpoint, and counting what it serves
// ---------------------------------------------------------------------------------------------------------------------------------

/** The OpenAI-compatible server the harness's stack manages (openclaw-config/brain-models.json: llama-server on 127.0.0.1:8089). */
export const STACK_ENDPOINT = "http://127.0.0.1:8089/v1";

export interface FoundEndpoint {
  baseUrl: string;
  model?: string;
  /** Where the address came from: "env", "stack config" or "stack default". */
  source: string;
}

export interface EndpointLookup {
  endpoint: FoundEndpoint | null;
  /** In words: what was chosen, or why there is none. Never a made-up endpoint. */
  reason: string;
}

export interface EndpointSources {
  env?: Record<string, string | undefined>;
  /** The text of the stack's OpenClaw config (the `llama-cpp` provider block names the server); null when there is none. */
  configText?: () => string | null;
  fetchFn?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  timeoutMs?: number;
}

const isLoopback = (host: string): boolean => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.toLowerCase());

/** The `llama-cpp` provider's baseUrl in the stack's config text (same rule as scripts/stack.mjs parseLlamaBaseUrl). */
export function llamaBaseUrlFromConfig(text: string): string | null {
  const m = /["']?llama-cpp["']?\s*:\s*\{[^}]*?baseUrl\s*:\s*["']([^"']+)["']/s.exec(text);
  return m === null ? null : (m[1] ?? null);
}

/**
 * Finds the local OpenAI-compatible endpoint the harness manages and checks that it answers. Order: HARNESS_LOCAL_ENDPOINT, the stack
 * config's `llama-cpp` provider, the stack's documented address. Loopback only. Harness-Studio does not start it here: when nothing answers
 * the result is `endpoint: null` and the reason says so.
 */
export async function resolveLocalEndpoint(src: EndpointSources = {}): Promise<EndpointLookup> {
  const env = src.env ?? process.env;
  const get = src.fetchFn ?? (async (url: string, init?: { signal?: AbortSignal }) => fetch(url, init));
  const timeoutMs = src.timeoutMs ?? 1500;
  const candidates: Array<{ url: string; source: string }> = [];
  const fromEnv = env["HARNESS_LOCAL_ENDPOINT"];
  if (fromEnv !== undefined && fromEnv !== "") candidates.push({ url: fromEnv, source: "env HARNESS_LOCAL_ENDPOINT" });
  let cfg: string | null = null;
  try {
    cfg = src.configText?.() ?? null;
  } catch { /* no config */ }
  const fromCfg = cfg !== null ? llamaBaseUrlFromConfig(cfg) : null;
  if (fromCfg !== null) candidates.push({ url: fromCfg, source: "stack config (llama-cpp provider)" });
  candidates.push({ url: STACK_ENDPOINT, source: "stack default (brain-models.json)" });
  const tried: string[] = [];
  for (const c of candidates) {
    let u: URL;
    try {
      u = new URL(c.url);
    } catch {
      tried.push(c.url + " (not a URL)");
      continue;
    }
    if (!isLoopback(u.hostname)) {
      tried.push(c.url + " (not on this computer: skipped)");
      continue;
    }
    const base = c.url.replace(/\/+$/, "");
    const root = base.replace(/\/v1$/, "");
    const ask = async (url: string): Promise<{ ok: boolean; body: string }> => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const r = await get(url, { signal: ctl.signal });
        return { ok: r.ok, body: r.ok ? await r.text() : "" };
      } catch {
        return { ok: false, body: "" };
      } finally {
        clearTimeout(timer);
      }
    };
    const models = await ask(base + "/models");
    const alive = models.ok || (await ask(root + "/health")).ok;
    if (!alive) {
      tried.push(c.url + " (no answer)");
      continue;
    }
    let model: string | undefined;
    try {
      const id = (JSON.parse(models.body) as { data?: Array<{ id?: unknown }> }).data?.[0]?.id;
      if (typeof id === "string" && id !== "") model = id;
    } catch { /* /health only */ }
    return { endpoint: { baseUrl: base, ...(model !== undefined ? { model } : {}), source: c.source }, reason: "local endpoint " + base + " answers (" + c.source + ")" + (model !== undefined ? ", model " + model : "") };
  }
  return { endpoint: null, reason: "no local endpoint: nothing answers on " + tried.join("; ") + ". The harness's llama-server is not running (it is started by the stack, not by this check)." };
}

export interface CountingProxy {
  /** The endpoint to give the CLI: the same path as the upstream, on an ephemeral loopback port. */
  baseUrl: string;
  /** Inference requests the upstream answered (2xx) through this proxy. The CLI only reaches the model through here, so this is a real count. */
  hits: () => number;
  close: () => Promise<void>;
}

const INFERENCE = /\/(?:chat\/completions|completions|responses|messages|embeddings)$/;

/**
 * A loopback relay in front of the endpoint that counts the inference requests it forwards and the upstream answers with 2xx. The CLI
 * is pointed at the relay, so "the counter moved" means "this run's request reached the local model", independent of whether the
 * server offers a metrics page. Ephemeral port, 127.0.0.1 only, closed after the run.
 */
export async function startCountingProxy(upstreamBase: string): Promise<CountingProxy> {
  const up = new URL(upstreamBase.replace(/\/+$/, ""));
  let served = 0;
  const server = http.createServer((req, res) => {
    const target = { host: up.hostname.replace(/^\[|\]$/g, ""), port: up.port === "" ? 80 : Number(up.port), method: req.method, path: req.url ?? "/", headers: { ...req.headers, host: up.host } };
    const out = http.request(target, (r) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (req.method === "POST" && INFERENCE.test(path) && (r.statusCode ?? 500) < 300) served++;
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(out);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: "http://127.0.0.1:" + port + up.pathname.replace(/\/+$/, ""),
    hits: () => served,
    close: () => new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

/** A run request with the injection's variables and arguments added (the injection wins over what the request already sets). */
export function applyInjection<R extends { env?: Record<string, string>; extraArgs?: string[] }>(req: R, plan: Pick<InjectionPlan, "env" | "args">): R {
  return { ...req, env: { ...(req.env ?? {}), ...plan.env }, extraArgs: [...(req.extraArgs ?? []), ...plan.args] };
}

/** The stack's OpenClaw config (`.openclaw-harness-state/openclaw.json`), found by walking up from `from`; null when there is none. */
export function stackConfigText(from: string = process.cwd()): string | null {
  let dir = path.resolve(from);
  for (let i = 0; i < 6; i++) {
    const f = path.join(dir, ".openclaw-harness-state", "openclaw.json");
    try {
      if (fs.existsSync(f)) return fs.readFileSync(f, "utf8");
    } catch { /* unreadable: no config */ }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
