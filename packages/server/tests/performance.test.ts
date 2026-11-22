/** The performance dashboard: aggregation over ledger rows (percentiles, buckets, torn data, bounds) and GET /api/performance. */
import { afterAll, describe, expect, it } from "vitest";
import { aggregate, percentile, MAX_ROWS, type PerfRow } from "../src/performance/aggregate.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 16, 12, 30, 0);
const row = (o: Partial<PerfRow> = {}): PerfRow => ({ at: NOW - 1000, app: "codex", model: "gpt", result: "pass", durationMs: 100, ...o });

describe("percentile", () => {
  it("uses nearest rank and handles empty and single values", () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(v, 50), percentile(v, 90), percentile(v, 99), percentile(v, 100)]).toEqual([50, 90, 99, 100]);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 99)).toBe(7);
  });
});

describe("aggregate", () => {
  it("is empty and honest for an empty ledger", () => {
    const a = aggregate([], NOW);
    expect(a.total).toBe(0);
    expect(a.apps).toEqual([]);
    expect(a.overall).toMatchObject({ count: 0, successRate: 0, latencyMs: null });
    expect(a.hourly).toHaveLength(48);
    expect(a.daily).toHaveLength(30);
    expect(a.hourly.every((b) => b.calls === 0 && b.successRate === null)).toBe(true);
    expect(a.tokensPerSecond).toBeNull();
    expect(a.oldestAt).toBeNull();
  });

  it("groups per app and model with success rate, latency percentiles and error classes", () => {
    const rows: PerfRow[] = [
      ...Array.from({ length: 10 }, (_, i) => row({ durationMs: (i + 1) * 100 })),
      row({ result: "fail", errorClass: "timeout", durationMs: 5000 }),
      row({ result: "fail", errorClass: "quota", durationMs: 0 }),
      row({ result: "fail", durationMs: 0 }),
      row({ app: "gemini", model: "flash", durationMs: 50 }),
    ];
    const a = aggregate(rows, NOW);
    const codex = a.apps.find((x) => x.app === "codex")!;
    expect(codex).toMatchObject({ count: 13, pass: 10, fail: 3 });
    expect(codex.successRate).toBeCloseTo(10 / 13);
    // durationMs 0 is "not measured" and stays out of latency: 11 timed rows
    expect(codex.timedCount).toBe(11);
    expect(codex.latencyMs).toEqual({ p50: 600, p90: 1000, p99: 5000 });
    expect(codex.errors).toEqual({ timeout: 1, quota: 1, other: 1 });
    expect(codex.models).toHaveLength(1);
    expect(a.apps.map((x) => x.app)).toEqual(["codex", "gemini"]);
    expect(a.errors.map((e) => e.errorClass).sort()).toEqual(["other", "quota", "timeout"]);
    expect(a.apps.find((x) => x.app === "gemini")!.latencyMs).toEqual({ p50: 50, p90: 50, p99: 50 });
  });

  it("buckets hourly (48 h) and daily (30 d), ignoring rows outside the window", () => {
    const rows = [
      row({ at: NOW - 10 }), row({ at: NOW - 20, result: "fail" }),
      row({ at: NOW - 3 * HOUR }),
      row({ at: NOW - 47 * HOUR }),
      row({ at: NOW - 49 * HOUR }),
      row({ at: NOW - 40 * 24 * HOUR }),
    ];
    const a = aggregate(rows, NOW);
    const last = a.hourly[47]!;
    expect(last.start).toBe(Math.floor(NOW / HOUR) * HOUR);
    expect(last).toMatchObject({ calls: 2, pass: 1, successRate: 0.5 });
    expect(a.hourly[44]!.calls).toBe(1);
    expect(a.hourly.reduce((n, b) => n + b.calls, 0)).toBe(4);
    expect(a.daily).toHaveLength(30);
    expect(a.daily[29]!.calls).toBeGreaterThanOrEqual(2);
    expect(a.daily.reduce((n, b) => n + b.calls, 0)).toBe(5);
    expect(a.hourly.every((b, i) => i === 0 || b.start - a.hourly[i - 1]!.start === HOUR)).toBe(true);
  });

  it("survives torn or malformed rows", () => {
    const bad = [null, 7, {}, { app: "x" }, row({ result: "maybe" }), row({ at: Number.NaN }), row({ app: "" }), row({ durationMs: Number.NaN }), row({ durationMs: -5 }), row({ result: "fail", errorClass: undefined })] as unknown as PerfRow[];
    const a = aggregate(bad, NOW);
    expect(a.total).toBe(3);
    expect(a.overall).toMatchObject({ pass: 2, fail: 1, timedCount: 1 });
    expect(a.errors).toEqual([{ errorClass: "other", count: 1 }]);
  });

  it("stays bounded on a large ledger", () => {
    const n = MAX_ROWS + 5000;
    const rows = Array.from({ length: n }, (_, i) => row({ at: NOW - (n - i), app: "app" + (i % 200), model: "m" + (i % 500), durationMs: 1 + (i % 977) }));
    const t0 = Date.now();
    const a = aggregate(rows, NOW);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(a.total).toBe(MAX_ROWS);
    expect(a.apps.length).toBeLessThanOrEqual(60);
    expect(a.apps.every((x) => x.models.length <= 40)).toBe(true);
  });
});

describe("GET /api/performance", () => {
  let t: TestApp | undefined;
  afterAll(async () => { await t?.app.close(); });

  it("is empty on a fresh install, then reflects recorded outcomes and exposes quota and brain facts", async () => {
    t = await makeTestApp();
    const get = async () => (await t!.app.inject({ method: "GET", url: "/api/performance" })).json() as Record<string, any>;
    const empty = await get();
    expect(empty.total).toBe(0);
    expect(empty.apps).toEqual([]);
    expect(empty.tokensPerSecond).toBeNull();
    expect(empty.brain).toMatchObject({ decisions: 0, fallbacks: 0, fallbackRate: null, lastDecision: null, latencyHistory: "not kept" });
    expect(empty.quota.limits).toMatchObject({ allowPaid: false, maxTokensPerDay: null });
    expect(empty.quota.today).toMatchObject({ tokens: 0 });
    expect(Array.isArray(empty.quota.apps)).toBe(true);

    const post = (body: object) => t!.app.inject({ method: "POST", url: "/api/outcomes", payload: body });
    await post({ app: "codex", model: "gpt", via: "headless", level: "easy", result: "pass", durationMs: 1200 });
    await post({ app: "codex", model: "gpt", level: "easy", result: "fail", errorClass: "quota", durationMs: 300 });
    const v = await get();
    expect(v.total).toBe(2);
    expect(v.apps[0]).toMatchObject({ app: "codex", count: 2, pass: 1, fail: 1, errors: { quota: 1 } });
    expect(v.apps[0].models[0]).toMatchObject({ model: "gpt", count: 2 });
    expect(v.hourly).toHaveLength(48);
    expect(v.hourly[47].calls).toBe(2);
  });
});
