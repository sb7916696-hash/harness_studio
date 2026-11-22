/** Benchmarks: normalised cache, name matching, scoreFor, refresh with a fake fetch (no network), and the safe runner. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { ServerContext } from "../src/context.js";
import { levelResolver } from "../src/router/levels.js";
import { BenchmarkStore, registerBenchmarkRoutes, scoreFor, SourceIndex, tokens } from "../src/benchmarks/index.js";
import { lmarenaUrl } from "../src/benchmarks/sources.js";
import { RunBodySchema, accountProblem, runBenchmarks, type Classified, type RunnerDeps, type Target } from "../src/benchmarks/runner.js";
import type { BenchmarkSource, FetchLike } from "../src/benchmarks/types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-test-"));
const T0 = Date.UTC(2026, 10, 12);

const ROWS = [
  ["Claude Opus 4.6 (High)", 1500], ["Claude Opus 4.6 (Low)", 1490], ["GPT-5", 1480], ["GPT-5 Mini", 1400],
  ["Qwen3 32B", 1300], ["Qwen3 235B", 1350], ["Gemma 3 27B Instruct", 1250], ["Llama 3.1 8B", 1100],
] as const;

function fakeFetch(opts: { fail?: boolean } = {}): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    if (opts.fail) throw new Error("fetch failed");
    const offset = Number(new URL(url).searchParams.get("offset"));
    const rows = offset === 0 ? ROWS.map(([model_name, rating], i) => ({ row: { model_name, organization: "x", rating, rating_lower: rating - 5, rating_upper: rating + 5, vote_count: 100, rank: i + 1, category: "overall", leaderboard_publish_date: "2026-11-11" } })) : [];
    return { ok: true, status: 200, json: async () => ({ rows, num_rows_total: ROWS.length }) };
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const source = (names: Array<[string, number]>): BenchmarkSource => ({ id: "s", sourceUrl: "u", datasetUrl: "d", retrievedAt: T0, metric: "rating", fields: [], slice: "x", entries: names.map(([name, rating]) => ({ name, rating })) });

describe("name matching: a bracketed release stamp is a different model, an effort word is not", () => {
  const idx = new SourceIndex(source([["DeepSeek V3 (0324)", 1300], ["DeepSeek V3.1", 1350], ["Claude Opus 4.6 (High)", 1500], ["Claude Opus 4.6 (Low)", 1480], ["Qwen3 235B (Thinking)", 1400]]));
  it("does not take DeepSeek V3 (0324) for deepseek-v3, but matches its own id", () => {
    expect(idx.match("deepseek-v3")).toBeNull();
    expect(idx.match("deepseek-v3-0324")).toMatchObject({ rating: 1300, confidence: 1 });
  });
  it("still averages genuine effort variants", () => {
    expect(idx.match("claude-opus-4-6")).toMatchObject({ rating: 1490, variants: 2, confidence: 0.9 });
    expect(idx.match("qwen3-235b")).toMatchObject({ rating: 1400, variants: 1 });
  });
});

describe("name matching", () => {
  const idx = new SourceIndex(source(ROWS.map(([n, r]) => [n, r])));
  it("matches ids to names with explicit confidence", () => {
    expect(idx.match("gpt-5")).toMatchObject({ confidence: 1, rating: 1480 });
    expect(idx.match("openai/gpt-5-mini")).toMatchObject({ confidence: 1, rating: 1400 });
    expect(idx.match("gemma-3-27b-it")).toMatchObject({ confidence: 0.9 });
    expect(idx.match("claude-opus-4-6-20260101")).toMatchObject({ confidence: 0.85, variants: 2, rating: 1495 });
  });
  it("never guesses a lookalike", () => {
    expect(idx.match("gpt-4")).toBeNull();
    expect(idx.match("qwen3-30b")).toBeNull();
    expect(idx.match("llama-3-1-70b")).toBeNull();
    expect(idx.match("claude-opus-4-5")).toBeNull();
    expect(idx.match("")).toBeNull();
    expect(idx.match("claude-opus-4-6-20260101", 0.9)).toBeNull();
  });
  it("refuses ambiguity", () => {
    const amb = new SourceIndex(source([["Foo Chat", 1], ["Foo Instruct", 2]]));
    expect(amb.match("foo")).toBeNull();
  });
  it("tokenises", () => expect(tokens("anthropic/claude-opus-4.6:beta")).toEqual(["claude", "opus", "4", "6", "beta"]));
});

describe("store", () => {
  it("refreshes from a fake fetch, persists, and scores 0..100 or null", async () => {
    const dir = tmp();
    const f = fakeFetch();
    const s = BenchmarkStore.inDataDir(dir, () => T0);
    const r = await s.refresh(f);
    expect(r).toMatchObject({ refreshed: ["lmarena"], errors: {}, skipped: false });
    expect(f.calls[0]).toBe(lmarenaUrl(0));
    const again = BenchmarkStore.inDataDir(dir, () => T0 + 1000);
    expect(again.data().sources["lmarena"]).toMatchObject({ metric: "rating", retrievedAt: T0 });
    expect(again.data().sources["lmarena"]!.entries).toHaveLength(ROWS.length);
    expect(again.scoreFor("llama-3-1-8b")).toBe(0);
    expect(again.scoreFor("claude-opus-4-6-20260101")).toBeGreaterThan(90);
    expect(again.scoreFor("some-unknown-model")).toBeNull();
  });
  it("is limited to once per window unless forced, and keeps old data on failure", async () => {
    let t = T0;
    const s = new BenchmarkStore(null, () => t);
    await s.refresh(fakeFetch());
    t += 1000;
    const f2 = fakeFetch();
    expect((await s.refresh(f2)).skipped).toBe(true);
    expect(f2.calls).toHaveLength(0);
    const bad = await s.refresh(fakeFetch({ fail: true }), { force: true });
    expect(bad.errors["lmarena"]).toMatch(/fetch failed/);
    expect(s.data().sources["lmarena"]!.entries.length).toBe(ROWS.length);
    expect(s.data().lastAttempt?.ok).toBe(false);
  });
  it("returns null with no cache; exported scoreFor fits the level resolver", () => {
    expect(new BenchmarkStore(null).scoreFor("gpt-5")).toBeNull();
    const score: (id: string) => number | null = scoreFor;
    expect(() => levelResolver.configure({ score })).not.toThrow();
    levelResolver.configure({});
  });
});

const target: Target = { kind: "cli", agentId: "a" };
function deps(cost: Classified["cost"], answers: (p: string) => string, available = true) {
  const calls: string[] = [];
  const recorded: unknown[] = [];
  const d: RunnerDeps = {
    record: (o) => recorded.push(o),
    classify: async () => ({ available, cost, app: "a", model: "m", via: "headless", ...(available ? {} : { reason: "not installed" }) }),
    call: async (_t, p) => { calls.push(p); return { text: answers(p) }; },
  };
  return { d, calls, recorded };
}
const good = (p: string) => (p.includes("PONG") ? "PONG" : p.includes("17") ? "42" : "{\"ok\": true}");

describe("runner safety", () => {
  const body = (extra: object = {}) => RunBodySchema.parse({ targets: [target], ...extra });
  it("is a dry run by default and calls nothing", async () => {
    const { d, calls, recorded } = deps("local", good);
    const r = await runBenchmarks(body(), d);
    expect(r.dryRun).toBe(true);
    expect(calls).toHaveLength(0);
    expect(recorded).toHaveLength(0);
    expect(r.plan[0]).toMatchObject({ decision: "run", calls: 3 });
  });
  it("skips quota/paid targets unless confirmPaid, even when dryRun is false", async () => {
    const { d, calls } = deps("quota", good);
    const r = await runBenchmarks(body({ dryRun: false }), d);
    expect(calls).toHaveLength(0);
    expect(r.results[0]!.decision).toBe("skip");
    const ok = deps("quota", good);
    const r2 = await runBenchmarks(RunBodySchema.parse({ targets: [{ ...target, confirmPaid: true }], dryRun: false }), ok.d);
    expect(ok.calls).toHaveLength(3);
    expect(r2.results[0]!.passed).toBe(3);
  });
  it("runs a free target, records outcomes without prompt text, and flags insane answers", async () => {
    const { d, recorded } = deps("free", (p) => (p.includes("PONG") ? "I refuse" : good(p)));
    const r = await runBenchmarks(body({ dryRun: false }), d);
    expect(r.results[0]!.passed).toBe(2);
    expect(recorded).toHaveLength(3);
    expect(JSON.stringify(recorded)).not.toMatch(/Reply with/);
    expect(recorded[0]).toMatchObject({ result: "fail", errorClass: "bad-output" });
  });
  it("calls a sign-in or limit message an auth or quota problem, not bad output (real Claude Code reply when logged out)", async () => {
    const { d, recorded } = deps("quota", () => "Not logged in · Please run /login");
    const r = await runBenchmarks(RunBodySchema.parse({ targets: [{ ...target, confirmPaid: true }], dryRun: false }), d);
    expect(r.results[0]!.results.every((x) => x.sane === false && x.errorClass === "auth")).toBe(true);
    expect(r.results[0]!.results[0]!.note).toMatch(/not signed in/);
    expect(recorded[0]).toMatchObject({ result: "fail", errorClass: "auth" });
    expect(JSON.stringify(recorded)).not.toMatch(/logged in/i); // no reply text is kept
    const limited = deps("quota", () => "You have reached your usage limit for today");
    const r2 = await runBenchmarks(RunBodySchema.parse({ targets: [{ ...target, confirmPaid: true }], dryRun: false }), limited.d);
    expect(r2.results[0]!.results[0]!.errorClass).toBe("quota");
    // A long answer that merely mentions a word is still just a wrong answer.
    expect(accountProblem("PONG ".repeat(200) + "unauthorized")).toBeNull();
    expect(accountProblem("The capital is Paris")).toBeNull();
  });
  it("records failures from thrown errors and never runs unreachable targets", async () => {
    const t = deps("local", () => { throw new Error("boom"); });
    const r = await runBenchmarks(body({ dryRun: false }), t.d);
    expect(r.results[0]!.results.every((x) => !x.success)).toBe(true);
    const u = deps("local", good, false);
    await runBenchmarks(body({ dryRun: false }), u.d);
    expect(u.calls).toHaveLength(0);
  });
  it("caps total calls and validates limits", async () => {
    const two = RunBodySchema.parse({ targets: [target, { kind: "cli", agentId: "b" }], dryRun: false, maxCalls: 3 });
    const { d, calls } = deps("local", good);
    await runBenchmarks(two, d);
    expect(calls).toHaveLength(3);
    expect(() => RunBodySchema.parse({ targets: [target], maxCalls: 9999 })).toThrow();
    expect(() => RunBodySchema.parse({ targets: [target], maxTokens: 100000 })).toThrow();
    expect(() => RunBodySchema.parse({ targets: [] })).toThrow();
  });
});

describe("routes", () => {
  it("GET, refresh and a default dry run, with no network", async () => {
    const dir = tmp();
    const app = Fastify();
    const ctx = { dataDir: dir, config: {} } as unknown as ServerContext;
    const { d } = deps("local", good);
    const { record: _r, ...rest } = d;
    registerBenchmarkRoutes(app, ctx, { fetch: fakeFetch(), runnerDeps: () => rest });
    const get0 = (await app.inject({ method: "GET", url: "/api/benchmarks" })).json();
    expect(get0.data).toEqual({});
    expect(get0.run.dryRunDefault).toBe(true);
    const ref = (await app.inject({ method: "POST", url: "/api/benchmarks/refresh", payload: {} })).json();
    expect(ref.refreshed).toEqual(["lmarena"]);
    const get1 = (await app.inject({ method: "GET", url: "/api/benchmarks" })).json();
    expect(get1.data.lmarena.entries).toHaveLength(ROWS.length);
    const run = (await app.inject({ method: "POST", url: "/api/benchmarks/run", payload: { targets: [target] } })).json();
    expect(run.dryRun).toBe(true);
    expect(run.totalCalls).toBe(0);
    expect(fs.existsSync(path.join(dir, "outcomes", "outcomes.jsonl"))).toBe(false);
    const bad = await app.inject({ method: "POST", url: "/api/benchmarks/run", payload: { targets: [] } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });
});
