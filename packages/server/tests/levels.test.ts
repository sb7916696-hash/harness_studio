/**
 * Five-level model classification (router/levels.ts): derivation from signals, the mapping down to the
 * three wire tiers the trained brain sees, and the candidates that expose it.
 */
import { describe, expect, it } from "vitest";
import { buildCandidates, toWireCandidates } from "../src/inventory/candidates.js";
import { LEVEL_BAND_CUTS, LEVEL_FIT, LEVEL_TABLE, LEVELS, LevelResolver, MIN_CALIBRATION_SAMPLE, compareLevels, deriveLevel, fitFor, levelFromScore, levelToWire, proposeThresholds, quantile, strongestLevel, qualityPoints, directPoints, type Level } from "../src/router/levels.js";
import type { Difficulty } from "../src/router/rate.js";

describe("five-level classification", () => {
  it("orders LOW < MEDIUM < HIGH < MAX < EXTRA and maps every level to a wire tier the brain knows", () => {
    expect(LEVELS).toEqual(["low", "medium", "high", "max", "extra"]);
    expect(compareLevels("low", "extra")).toBeLessThan(0);
    for (const l of LEVEL_TABLE) expect(["strong", "balanced", "fast"]).toContain(levelToWire(l.id));
    expect(LEVELS.map(levelToWire)).toEqual(["fast", "balanced", "strong", "strong", "strong"]);
    expect(strongestLevel(["medium", "max", "low"])).toBe("max");
    expect(strongestLevel([])).toBeNull();
  });

  it("derives a level from a benchmark score by the table's thresholds", () => {
    // Calibrated 2026-12-10 (see LEVEL_TABLE): 0 / 57 / 76 / 89 / 97.
    expect(LEVEL_TABLE.map((l) => l.minScore)).toEqual([0, 57, 76, 89, 97]);
    expect(levelFromScore(0)).toBe("low");
    expect(levelFromScore(56.9)).toBe("low");
    expect(levelFromScore(57)).toBe("medium");
    expect(levelFromScore(75.9)).toBe("medium");
    expect(levelFromScore(76)).toBe("high");
    expect(levelFromScore(88.9)).toBe("high");
    expect(levelFromScore(89)).toBe("max");
    expect(levelFromScore(96.9)).toBe("max");
    expect(levelFromScore(97)).toBe("extra");
    expect(levelFromScore(250)).toBe("extra");
    const r = deriveLevel({ modelId: "m", legacyTier: "fast" }, { score: () => 99 });
    expect(r).toMatchObject({ level: "extra", wire: "strong", basis: "benchmark", confidence: "measured", score: 99 });
  });

  it("estimates from the catalog tier when there is no score, and never reaches MAX or EXTRA that way", () => {
    expect(deriveLevel({ modelId: "a", legacyTier: "fast" })).toMatchObject({ level: "low", wire: "fast", basis: "estimate", confidence: "estimated" });
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced" })).toMatchObject({ level: "medium", wire: "balanced" });
    expect(deriveLevel({ modelId: "a", legacyTier: "strong" })).toMatchObject({ level: "high", wire: "strong" });
    expect(deriveLevel({ modelId: "a", legacyTier: "strong", priceInPerM: 75, contextWindow: 2_000_000 }).level).toBe("high");
    expect(deriveLevel({ modelId: "a" }).level).toBe("medium"); // nothing known: the middle, flagged as an estimate
  });

  it("adjusts an estimate by context window and price, and a missing score or price changes nothing", () => {
    expect(deriveLevel({ modelId: "a", legacyTier: "strong", contextWindow: 4_096 }).level).toBe("low");
    expect(deriveLevel({ modelId: "a", legacyTier: "strong", contextWindow: 16_000 }).level).toBe("medium");
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced", priceInPerM: 15 }).level).toBe("high");
    expect(deriveLevel({ modelId: "a", legacyTier: "strong", priceInPerM: 0.1 }).level).toBe("medium");
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced", priceInPerM: 0 }).level).toBe("medium"); // 0 means no price given
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced", contextWindow: null, priceInPerM: null }).level).toBe("medium");
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced" }, { score: () => null }).basis).toBe("estimate");
    expect(deriveLevel({ modelId: "a", legacyTier: "balanced" }, { score: () => { throw new Error("broken scorer"); } }).basis).toBe("estimate");
  });

  it("a manual override beats a benchmark score, and is found by pool key first, then model id", () => {
    const overrides: Record<string, "extra" | "low"> = { "agent/m": "extra", other: "low" };
    const override = (key: string, id: string) => overrides[key] ?? overrides[id] ?? null;
    expect(deriveLevel({ key: "agent/m", modelId: "m", legacyTier: "fast" }, { override, score: () => 10 })).toMatchObject({ level: "extra", basis: "override", confidence: "manual" });
    expect(deriveLevel({ key: "x/other", modelId: "other", legacyTier: "strong" }, { override }).level).toBe("low");
  });

  it("the shared resolver uses what was configured", () => {
    const r = new LevelResolver();
    expect(r.resolve({ modelId: "m", legacyTier: "balanced" }).basis).toBe("estimate");
    r.configure({ score: (id) => (id === "m" ? 90 : null), sources: () => ["aider", "swe-bench"] });
    expect(r.resolve({ modelId: "m", legacyTier: "balanced" })).toMatchObject({ level: "max", basis: "benchmark", sources: ["aider", "swe-bench"] });
    expect(r.resolve({ modelId: "n", legacyTier: "balanced" }).basis).toBe("estimate");
  });
});

describe("calibration helpers", () => {
  it("thresholds are the documented quantile bands of the sample, rounded down, with LOW at 0", () => {
    expect(LEVEL_BAND_CUTS.map((c) => c.below)).toEqual([0, 0.25, 0.55, 0.8, 0.95]);
    const sample = Array.from({ length: 101 }, (_, i) => i); // 0..100: quantile q is the score 100*q
    expect(proposeThresholds(sample)).toEqual({ low: 0, medium: 25, high: 55, max: 80, extra: 95 });
    expect(quantile([10, 20], 0.5)).toBe(15);
    expect(quantile([], 0.5)).toBeNull();
    expect(proposeThresholds([])).toBeNull();
    expect(MIN_CALIBRATION_SAMPLE).toBe(25);
  });
});

describe("the fit table (levels used in ranking)", () => {
  it("easy prefers LOW then MEDIUM and keeps strong models for harder work", () => {
    const order = [...LEVELS].sort((a, b) => fitFor("easy", b) - fitFor("easy", a));
    expect(order).toEqual(["low", "medium", "high", "max", "extra"]);
  });
  it("medium prefers MEDIUM then HIGH", () => {
    const order = [...LEVELS].sort((a, b) => fitFor("medium", b) - fitFor("medium", a));
    expect(order.slice(0, 2)).toEqual(["medium", "high"]);
    expect(fitFor("medium", "low")).toBeGreaterThan(fitFor("medium", "extra"));
  });
  it("hard needs HIGH, MAX or EXTRA first, the higher the better, and MEDIUM and LOW only after", () => {
    const strong = (["high", "max", "extra"] as const).map((l) => fitFor("hard", l));
    expect(Math.min(...strong)).toBeGreaterThan(fitFor("hard", "medium"));
    expect(fitFor("hard", "medium")).toBeGreaterThan(fitFor("hard", "low"));
    expect(fitFor("hard", "extra")).toBeGreaterThan(fitFor("hard", "high"));
  });
  it("matches the old three-tier numbers for LOW/MEDIUM/HIGH, except medium work now rates HIGH nearer MEDIUM", () => {
    expect(LEVEL_FIT.hard).toMatchObject({ high: 30, medium: 15, low: 0 });
    expect(LEVEL_FIT.easy).toMatchObject({ high: 0, medium: 15, low: 30 });
    expect(LEVEL_FIT.medium).toMatchObject({ medium: 30, low: 10, high: 22 });
  });
});

describe("candidates carry the level, the wire stays three tiers", () => {
  const report = { generatedAt: 0, apps: [], runtimes: [], models: [] } as never;
  const mk = (models: Array<{ modelId: string; tier: "fast" | "balanced" | "strong"; contextWindow?: number | null }>) => buildCandidates(report, {
    installed: async () => [{ id: "app1", name: "App One", path: "x", ready: true, kind: "cli" } as never],
    resting: () => [],
    windowState: () => undefined,
    poolAgents: () => [{ agentId: "app1", name: "App One" }],
    poolModels: () => models,
    workers: () => new Set(["app1"]),
  });

  it("maps the strongest model's level down to the wire tier", async () => {
    const [c] = await mk([{ modelId: "a", tier: "fast" }, { modelId: "b", tier: "strong" }]);
    expect(c).toMatchObject({ level: "high", tier: "strong", levelBasis: "estimate" });
    const wire = toWireCandidates([c!]);
    expect(wire[0]!.tier).toBe("strong");
    expect(Object.keys(wire[0]!)).not.toContain("level"); // the brain's format is unchanged
  });

  it("keeps the old three-tier answer for catalog-only data, and lowers it only on evidence", async () => {
    expect((await mk([{ modelId: "a", tier: "balanced" }]))[0]).toMatchObject({ level: "medium", tier: "balanced" });
    expect((await mk([{ modelId: "a", tier: "strong", contextWindow: 4096 }]))[0]).toMatchObject({ level: "low", tier: "fast" });
    expect((await mk([]))[0]).toMatchObject({ level: null, tier: null, routable: false });
  });
});

describe("quality on hard work", () => {
  const total = (task: Difficulty, level: Level, score: number | null, direct: boolean) => fitFor(task, level) + qualityPoints(task, score) + (direct ? directPoints(task) : 0);

  it("puts a clearly stronger measured model before a weaker one that is only quicker to reach", () => {
    expect(total("hard", "extra", 86, false)).toBeGreaterThan(total("hard", "max", 71, true));
  });

  it("leaves easy and medium work ranked by level, with the quick way preferred", () => {
    expect(qualityPoints("easy", 95)).toBe(0);
    expect(qualityPoints("medium", 95)).toBe(0);
    expect(directPoints("medium")).toBe(20);
    expect(qualityPoints("hard", null)).toBe(0);
  });
});
