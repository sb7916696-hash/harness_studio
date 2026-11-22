/**
 * GET  /api/benchmarks          cached public benchmark data + status (and the run limits)
 * POST /api/benchmarks/refresh  user-triggered refresh of the public data (keeps the old data on failure)
 * POST /api/benchmarks/run      { targets, dryRun (default true), maxCalls, maxTokens }: benchmark the targets
 *
 * Nothing here runs on a timer or at start-up.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ProviderId } from "@harness-studio/providers";
import type { ServerContext } from "../context.js";
import { parseBody } from "../errors.js";
import { ledgerFor } from "../outcomes/index.js";
import { createRunSandbox } from "../router/run-sandbox.js";
import { installedAgents, runHeadless, waysFor } from "../router/transports.js";
import { benchmarkStoreFor, setDefaultBenchmarkDataDir } from "./store.js";
import { DEFAULT_MAX_CALLS, DEFAULT_MAX_TOKENS, HARD_MAX_CALLS, HARD_MAX_TOKENS, MAX_OUTPUT_CHARS, PROMPTS, RunBodySchema, runBenchmarks, type Classified, type RunnerDeps, type Target } from "./runner.js";
import type { FetchLike } from "./types.js";

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llama.cpp", "llamacpp", "jan"]);
const isFree = (m: { id: string; displayName?: string; inputCostPerMTok?: number; outputCostPerMTok?: number }): boolean =>
  (m.inputCostPerMTok === 0 && m.outputCostPerMTok === 0) || /\(free\)|:free\b|-free\b/i.test((m.displayName ?? "") + " " + m.id);

const RefreshBodySchema = z.object({ force: z.boolean().optional() }).default({});

export interface BenchmarkRouteOptions {
  /** Tests inject a fake fetch; the default is the global one. */
  fetch?: FetchLike;
  /** Tests inject fake targets; the default reaches installed CLI agents and connected providers. */
  runnerDeps?: (app: FastifyInstance, ctx: ServerContext) => Omit<RunnerDeps, "record">;
}

/** Real reach: installed CLI agents (headless, read-only, in a throwaway sandbox) and registered provider adapters. */
export function defaultRunnerDeps(app: FastifyInstance, ctx: ServerContext): Omit<RunnerDeps, "record"> {
  const providerModel = async (providerId: string, modelId: string) => {
    const res = await app.inject({ method: "GET", url: "/api/providers", headers: ctx.config.authToken !== undefined ? { authorization: "Bearer " + ctx.config.authToken } : {} });
    if (res.statusCode !== 200) return null;
    const body = res.json<{ providers: Array<{ id: string; status: string; models: Array<{ id: string; displayName?: string; inputCostPerMTok?: number; outputCostPerMTok?: number }> }> }>();
    const p = body.providers.find((x) => x.id === providerId);
    return { connected: p?.status === "connected", model: p?.models.find((m) => m.id === modelId) };
  };
  return {
    async classify(target: Target): Promise<Classified> {
      if (target.kind === "cli") {
        const agent = (await installedAgents()).find((a) => a.id === target.agentId);
        const ways = waysFor(agent, false);
        const base = { app: target.agentId, model: target.model ?? "default", via: "headless" };
        if (agent === undefined) return { ...base, available: false, reason: "not installed", cost: "quota" };
        if (!ways.includes("headless")) return { ...base, available: false, reason: "no headless way in (the benchmark only uses one-shot read-only prompts)", cost: "quota" };
        return { ...base, available: true, cost: "quota" };
      }
      const base = { app: target.providerId, model: target.modelId, via: "direct" };
      if (ctx.registry.get(target.providerId as ProviderId) === undefined) return { ...base, available: false, reason: "not a built-in provider adapter (custom gateways are not supported by the benchmark runner)", cost: "unknown" };
      const found = await providerModel(target.providerId, target.modelId);
      if (found === null || !found.connected) return { ...base, available: false, reason: "provider not connected", cost: "unknown" };
      if (found.model === undefined) return { ...base, available: false, reason: "model not listed by the provider", cost: "unknown" };
      const local = LOCAL_PROVIDERS.has(target.providerId);
      const free = isFree(found.model);
      const priced = found.model.inputCostPerMTok !== undefined || found.model.outputCostPerMTok !== undefined;
      return { ...base, available: true, cost: local ? "local" : free ? "free" : priced ? "paid" : "unknown" };
    },
    async call(target, prompt, { maxTokens, signal }) {
      if (target.kind === "cli") {
        const sb = createRunSandbox({ taskId: "bench", agentId: target.agentId });
        const stop = new AbortController();
        const onAbort = () => stop.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          let text = "";
          let code: number | null = 0;
          let stderr = "";
          // The run's own sandbox env (temp dir, config files) so a benchmark call touches nothing of the user's.
          const request: Parameters<typeof runHeadless>[0] & { env: Record<string, string> } = { agentId: target.agentId, model: target.model ?? null, task: prompt, cwd: sb.dir, access: "read", signal: stop.signal, env: sb.env() };
          for await (const chunk of runHeadless(request)) {
            if (chunk.type === "text") text += chunk.text;
            else if (chunk.type === "exit") {
              code = chunk.code;
              stderr = chunk.stderr;
            }
            if (text.length > MAX_OUTPUT_CHARS) {
              stop.abort();
              break;
            }
          }
          if (signal.aborted) throw new Error("aborted");
          if (code !== 0 && code !== null && text.trim() === "") throw new Error("exit " + code + ": " + stderr.slice(-160));
          return { text: text.slice(0, MAX_OUTPUT_CHARS) };
        } finally {
          signal.removeEventListener("abort", onAbort);
          sb.dispose();
        }
      }
      const adapter = ctx.registry.require(target.providerId as ProviderId);
      let text = "";
      let tokens: number | undefined;
      for await (const ev of adapter.stream(
        { model: target.modelId, maxTokens, temperature: 0, messages: [{ id: "bench-1", role: "user", blocks: [{ kind: "text", text: prompt }] }] },
        { ...ctx.vault.authContext(), signal },
        signal,
      )) {
        if (ev.type === "text-delta") text += ev.text;
        else if (ev.type === "usage") tokens = ev.inputTokens + ev.outputTokens;
        else if ((ev as { type: string }).type === "error") throw new Error(String((ev as { message?: unknown }).message ?? "provider error"));
      }
      return { text, ...(tokens !== undefined ? { tokens } : {}) };
    },
  };
}

export function registerBenchmarkRoutes(app: FastifyInstance, ctx: ServerContext, opts: BenchmarkRouteOptions = {}): void {
  setDefaultBenchmarkDataDir(ctx.dataDir);
  const store = benchmarkStoreFor(ctx.dataDir);
  const ledger = ledgerFor(ctx.dataDir);
  let running = false;

  app.get("/api/benchmarks", async () => ({
    status: store.status(),
    data: store.data().sources,
    prompts: PROMPTS.map((p) => p.id),
    run: { dryRunDefault: true, defaultMaxCalls: DEFAULT_MAX_CALLS, hardMaxCalls: HARD_MAX_CALLS, defaultMaxTokens: DEFAULT_MAX_TOKENS, hardMaxTokens: HARD_MAX_TOKENS },
  }));

  app.post("/api/benchmarks/refresh", async (req) => {
    const body = parseBody(RefreshBodySchema, req.body ?? {});
    const fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    const result = await store.refresh(fetchFn, body.force === true ? { force: true } : {});
    return { ...result, status: store.status() };
  });

  app.post("/api/benchmarks/run", async (req, reply) => {
    const body = parseBody(RunBodySchema, req.body);
    if (running) return reply.code(409).send({ error: { code: "benchmark_running", message: "A benchmark run is already in progress." } });
    running = true;
    try {
      const deps = (opts.runnerDeps ?? defaultRunnerDeps)(app, ctx);
      return await runBenchmarks(body, { ...deps, record: (o) => ledger.record(o) });
    } finally {
      running = false;
    }
  });
}
