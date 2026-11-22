/**
 * Application benchmarking: a small fixed prompt set run on targets the user picked, measuring
 * latency, success and answer sanity, recorded as outcomes in the existing outcome ledger.
 *
 * Safety, in order:
 *  - Dry run by default: the plan is returned and nothing is called.
 *  - Only the targets listed in the request are ever called (nothing is discovered and run).
 *  - A target that is not known to be local or free (every CLI agent, whose quota is the user's;
 *    any priced model) also needs `confirmPaid: true` on that target.
 *  - Local first, then free, then the rest; total calls and output tokens are capped; read-only
 *    prompts only (CLI agents get "read" access in a throwaway sandbox folder).
 */
import { z } from "zod";
import { classifyError, hashPrompt, type ErrorClass, type OutcomeInput } from "../outcomes/index.js";

export const PROMPTS = [
  { id: "pong", text: "Reply with exactly one word: PONG", check: (a: string) => /^\W*pong\W*$/i.test(a.trim()) },
  { id: "sum", text: "What is 17 + 25? Reply with only the number.", check: (a: string) => /(^|\D)42(\D|$)/.test(a) && a.trim().length < 40 },
  {
    id: "json",
    text: 'Reply with only this JSON object and nothing else: {"ok": true}',
    check: (a: string) => {
      try {
        const v: unknown = JSON.parse(a.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
        return typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === true;
      } catch {
        return false;
      }
    },
  },
] as const;

export const HARD_MAX_CALLS = 30;
export const HARD_MAX_TOKENS = 256;
export const DEFAULT_MAX_CALLS = PROMPTS.length * 3;
export const DEFAULT_MAX_TOKENS = 64;
export const DEFAULT_TIMEOUT_MS = 60_000;
/** A CLI agent's output is cut here (its token use cannot be capped from outside). */
const MAX_OUTPUT_CHARS = 4_000;

export const TargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cli"), agentId: z.string().min(1).max(80), model: z.string().min(1).max(200).optional(), confirmPaid: z.boolean().optional() }),
  z.object({ kind: z.literal("model"), providerId: z.string().min(1).max(80), modelId: z.string().min(1).max(200), confirmPaid: z.boolean().optional() }),
]);
export const RunBodySchema = z.object({
  targets: z.array(TargetSchema).min(1).max(20),
  dryRun: z.boolean().default(true),
  maxCalls: z.number().int().min(1).max(HARD_MAX_CALLS).default(DEFAULT_MAX_CALLS),
  maxTokens: z.number().int().min(8).max(HARD_MAX_TOKENS).default(DEFAULT_MAX_TOKENS),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(DEFAULT_TIMEOUT_MS),
});
export type Target = z.infer<typeof TargetSchema>;
export type RunBody = z.infer<typeof RunBodySchema>;

export type CostClass = "local" | "free" | "paid" | "unknown" | "quota";

export interface Classified {
  /** Whether the harness can reach it at all right now. */
  available: boolean;
  reason?: string;
  cost: CostClass;
  /** Outcome ledger identity. */
  app: string;
  model: string;
  via: string;
}

export interface RunnerDeps {
  record(input: OutcomeInput): unknown;
  classify(target: Target): Promise<Classified>;
  /** One read-only prompt. Throws on failure. `tokens` only when the provider reported them. */
  call(target: Target, prompt: string, opts: { maxTokens: number; signal: AbortSignal }): Promise<{ text: string; tokens?: number }>;
  now?: () => number;
}

export interface PlannedTarget {
  target: Target;
  label: string;
  cost: CostClass;
  decision: "run" | "skip";
  reason: string;
  calls: number;
}

export interface CallResult {
  prompt: string;
  success: boolean;
  sane: boolean;
  latencyMs: number;
  errorClass: ErrorClass;
  /** Short note: the failure message, never the model's reply text. */
  note?: string;
  tokens?: number;
}

export interface TargetResult extends PlannedTarget {
  results: CallResult[];
  passed: number;
  medianLatencyMs: number | null;
}

export interface RunReport {
  dryRun: boolean;
  prompts: string[];
  limits: { maxCalls: number; maxTokens: number; timeoutMs: number };
  plan: PlannedTarget[];
  totalCalls: number;
  results: TargetResult[];
}

const ORDER: Record<CostClass, number> = { local: 0, free: 1, quota: 2, unknown: 3, paid: 4 };
const label = (t: Target) => (t.kind === "cli" ? "cli:" + t.agentId + (t.model !== undefined ? "/" + t.model : "") : "model:" + t.providerId + "/" + t.modelId);

/** Decides, per target, whether it would run: reachable, allowed by its cost class, within the call cap. */
export async function planRun(body: RunBody, deps: Pick<RunnerDeps, "classify">): Promise<{ plan: PlannedTarget[]; info: Map<PlannedTarget, Classified> }> {
  const info = new Map<PlannedTarget, Classified>();
  const rows: PlannedTarget[] = [];
  for (const target of body.targets) {
    let c: Classified;
    try {
      c = await deps.classify(target);
    } catch (e) {
      c = { available: false, reason: (e as Error).message, cost: "unknown", app: label(target), model: label(target), via: "unknown" };
    }
    const row: PlannedTarget = { target, label: label(target), cost: c.cost, decision: "run", reason: "", calls: PROMPTS.length };
    if (!c.available) {
      row.decision = "skip";
      row.reason = c.reason ?? "not reachable";
    } else if (c.cost !== "local" && c.cost !== "free" && target.confirmPaid !== true) {
      row.decision = "skip";
      row.reason = (c.cost === "quota" ? "uses the app's own account quota" : c.cost === "paid" ? "priced model" : "cost unknown") + "; set confirmPaid: true on this target to allow it";
    } else {
      row.reason = c.cost === "local" ? "local" : c.cost === "free" ? "free" : "explicitly confirmed by the request";
    }
    info.set(row, c);
    rows.push(row);
  }
  // Cheapest first, so a call cap cuts the costly ones, never the free ones.
  const ordered = [...rows].sort((a, b) => ORDER[a.cost] - ORDER[b.cost]);
  let left = body.maxCalls;
  for (const r of ordered) {
    if (r.decision !== "run") {
      r.calls = 0;
      continue;
    }
    if (left < PROMPTS.length) {
      r.decision = "skip";
      r.reason = "call cap (" + body.maxCalls + ") reached";
      r.calls = 0;
    } else left -= r.calls;
  }
  return { plan: ordered, info };
}

/** A short reply that is about the account, not an answer: "Not logged in · Please run /login", "usage limit reached". */
export function accountProblem(text: string): "auth" | "quota" | null {
  const t = text.trim();
  if (t.length > 600) return null; // a long reply is an answer, however it begins
  if (/not (?:logged|signed) in|please (?:run )?\/?log ?in|please sign ?in|sign in to|log in to|unauthori[sz]ed|invalid api key|missing api key|authentication (?:failed|required)/i.test(t)) return "auth";
  if (/usage limit|rate limit|quota|too many requests|insufficient (?:credit|balance)|out of credits|billing/i.test(t)) return "quota";
  return null;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

export async function runBenchmarks(body: RunBody, deps: RunnerDeps): Promise<RunReport> {
  const { plan, info } = await planRun(body, deps);
  const report: RunReport = {
    dryRun: body.dryRun,
    prompts: PROMPTS.map((p) => p.id),
    limits: { maxCalls: body.maxCalls, maxTokens: body.maxTokens, timeoutMs: body.timeoutMs },
    plan,
    totalCalls: 0,
    results: plan.map((p) => ({ ...p, results: [], passed: 0, medianLatencyMs: null })),
  };
  if (body.dryRun) return report;
  const now = deps.now ?? Date.now;
  for (const row of report.results) {
    if (row.decision !== "run") continue;
    const c = info.get(plan[report.results.indexOf(row)]!)!;
    for (const p of PROMPTS) {
      if (report.totalCalls >= body.maxCalls) break;
      report.totalCalls++;
      const started = now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), body.timeoutMs);
      const r: CallResult = { prompt: p.id, success: false, sane: false, latencyMs: 0, errorClass: "other" };
      try {
        const out = await deps.call(row.target, p.text, { maxTokens: body.maxTokens, signal: ac.signal });
        r.latencyMs = now() - started;
        if (out.tokens !== undefined) r.tokens = out.tokens;
        r.success = out.text.trim() !== "";
        r.sane = r.success && p.check(out.text);
        r.errorClass = r.sane ? "none" : "bad-output";
        if (!r.success) r.note = "empty answer";
        else if (!r.sane) {
          // An agent that is not signed in, or is out of allowance, "answers" with a message about that. It says nothing about the
          // model's quality, so it is an auth or quota problem (no weight against the model in the ledger), not bad output.
          const why = accountProblem(out.text);
          if (why === null) r.note = "answer failed the sanity check";
          else {
            r.errorClass = why;
            r.note = why === "auth" ? "the app answered with a sign-in message (not signed in)" : "the app answered with a usage-limit message";
          }
        }
      } catch (e) {
        r.latencyMs = now() - started;
        const msg = ac.signal.aborted ? "no answer within " + body.timeoutMs + "ms" : (e as Error).message;
        r.errorClass = classifyError("failed", msg);
        if (r.errorClass === "none") r.errorClass = "other";
        r.note = msg.slice(0, 200);
      } finally {
        clearTimeout(timer);
      }
      row.results.push(r);
      try {
        deps.record({
          app: c.app, model: c.model, via: c.via, intent: "other", level: "easy", result: r.sane ? "pass" : "fail",
          ...(r.sane ? {} : { errorClass: r.errorClass }), durationMs: Math.min(r.latencyMs, 24 * 3_600_000), promptHash: hashPrompt(p.text),
        });
      } catch { /* the ledger is advisory */ }
    }
    row.passed = row.results.filter((r) => r.sane).length;
    row.medianLatencyMs = median(row.results.filter((r) => r.success).map((r) => r.latencyMs));
  }
  return report;
}

export { MAX_OUTPUT_CHARS };
