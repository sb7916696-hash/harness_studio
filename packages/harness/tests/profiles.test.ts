import { describe, expect, it } from "vitest";
import { ModelProfileRegistry, validateBenchmarkFile } from "../src/routing/profiles.js";

const file = {
  version: 1 as const,
  entries: [{ match: "^anthropic/claude-opus", scores: { coding: 80, reasoning: 85 }, source: "https://example.org/leaderboard", asOf: "2026-10-01" }],
};

describe("ModelProfileRegistry", () => {
  it("an unknown model is a neutral 50 with low confidence", () => {
    expect(new ModelProfileRegistry().score("x/y", "coding")).toEqual({ value: 50, confidence: "low" });
  });

  it("uses the user's benchmark numbers, with their source, until live data builds up", () => {
    const registry = new ModelProfileRegistry();
    registry.setBenchmarks(file);
    expect(registry.score("anthropic/claude-opus-5-5", "coding")).toMatchObject({ value: 80, confidence: "medium", prior: { source: "https://example.org/leaderboard" } });
  });

  it("leans toward live numbers as samples accumulate", () => {
    const registry = new ModelProfileRegistry();
    registry.setBenchmarks({ version: 1, entries: [{ match: "m", scores: { reliability: 100 }, source: "s", asOf: "2026-01-01" }] });
    registry.recordFailure("p/m");
    const early = registry.score("p/m", "reliability").value;
    for (let i = 0; i < 30; i++) registry.recordFailure("p/m");
    const late = registry.score("p/m", "reliability");
    expect(early).toBeGreaterThanOrEqual(75);
    expect(late.value).toBeLessThan(25);
    expect(late.confidence).toBe("high");
  });

  it("measures speed in output tokens a second", () => {
    const registry = new ModelProfileRegistry();
    registry.recordSuccess("p/fast", 1000, 90);
    expect(registry.stat("p/fast")?.live.speed?.value).toBe(90);
  });

  it("saves after each sample, and can be reset", () => {
    let saved: Record<string, unknown> = {};
    const registry = new ModelProfileRegistry((s) => {
      saved = s;
    });
    registry.recordSuccess("p/m", 500, 10);
    expect(Object.keys(saved)).toEqual(["p/m"]);
    registry.reset();
    expect(saved).toEqual({});
  });

  it("refuses a benchmark file without sources or dates", () => {
    expect(() => validateBenchmarkFile({ version: 1, entries: [{ match: "x", scores: { coding: 50 }, asOf: "2026-01-01" }] })).toThrow(/source/);
    expect(() => validateBenchmarkFile({ version: 1, entries: [{ match: "x", scores: { coding: 500 }, source: "s", asOf: "2026-01-01" }] })).toThrow(/0 to 100/);
    expect(() => validateBenchmarkFile({ version: 1, entries: [{ match: "(", scores: {}, source: "s", asOf: "2026-01-01" }] })).toThrow(/pattern/);
  });
});
