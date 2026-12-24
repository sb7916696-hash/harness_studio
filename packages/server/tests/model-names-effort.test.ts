/** The name analysis in levels.ts, versionRanks, and effort choice (router/effort.ts). */
import { describe, expect, it } from "vitest";
import { chooseEffort } from "../src/router/effort.js";
import { effortRank } from "../src/router/control.js";
import { analyzeModelName, deriveLevel, versionRanks, type Level } from "../src/router/levels.js";

const NAMES: Array<[string, Level]> = [
  ["claude opus 5.5", "high"], ["Claude Opus 4.5", "high"], ["claude-opus-4-1", "high"],
  ["claude sonnet 5.5", "medium"], ["claude-sonnet-4-5", "medium"], ["claude-3-5-sonnet-20241022", "medium"],
  ["claude-haiku-4.5", "low"], ["claude-3-haiku", "low"],
  ["gemini-3-pro-preview", "high"], ["gemini 3 pro", "high"], ["Gemini 2.5 Pro", "high"],
  ["gemini-2.5-flash", "low"], ["gemini-2.5-flash-lite", "low"], ["gemini-3-flash", "low"],
  ["gpt-5-mini", "low"], ["gpt-5-nano", "low"], ["gpt-5-pro", "high"], ["gpt-4o-mini", "low"],
  ["o3", "high"], ["o3-pro", "high"], ["o4-mini", "low"],
  ["deepseek-reasoner", "high"], ["deepseek-chat", "medium"], ["deepseek-r1", "high"],
  ["qwen3-max", "high"], ["qwen-turbo", "low"], ["qwen3-coder-plus", "medium"],
  ["grok-4-fast", "low"], ["grok-code-fast-1", "low"],
  ["mistral-large-latest", "high"], ["mistral-small", "low"], ["mistral-medium", "medium"],
  ["glm-4.5-air", "low"], ["kimi-k2-thinking", "high"], ["command-r-plus", "medium"],
  ["gemini-2.5-flash-thinking", "medium"],
];
const UNKNOWN = ["gemini argon", "gpt-5", "gpt-5.5", "gpt-4o", "gpt-4.1", "grok-4", "glm-4.6", "kimi-k2", "big-pickle", "opencode/gpt-oss-120b"];

describe("name analysis", () => {
  it.each(NAMES)("reads %j as %s, an estimate with its reasons", (name, level) => {
    const r = deriveLevel({ modelId: name, legacyTier: "balanced" });
    expect(r.level).toBe(level);
    expect(r.basis).toBe("estimate");
    expect(r.confidence).toBe("estimated");
    expect(r.unmeasured).toBeUndefined();
    expect(r.reasons.join(" ")).toMatch(/name/);
  });

  it.each(UNKNOWN)("leaves the unknown name %j at the catalog default and flags it unmeasured", (name) => {
    const r = deriveLevel({ modelId: name, legacyTier: "balanced" });
    expect(r).toMatchObject({ level: "medium", basis: "estimate", unmeasured: true });
    expect(deriveLevel({ modelId: name, legacyTier: "strong" }).level).toBe("high");
  });

  it("covers at least 30 names across vendors", () => expect(NAMES.length).toBeGreaterThanOrEqual(30));

  it("never gives MAX or EXTRA from a name, even one that says max or ultra", () => {
    for (const n of ["qwen3-max", "gemini-ultra", "claude-opus-5.5", "o3-pro"]) expect(["low", "medium", "high"]).toContain(deriveLevel({ modelId: n }).level);
  });

  it("a benchmark score or the user's override beats the name, and MAX/EXTRA come only from those", () => {
    expect(deriveLevel({ modelId: "gemini-2.5-flash" }, { score: () => 97 })).toMatchObject({ level: "extra", basis: "benchmark" });
    expect(deriveLevel({ modelId: "gemini-2.5-flash" }, { override: () => "max" })).toMatchObject({ level: "max", basis: "override" });
  });

  it("reads the version as an ordering inside a family, not a date or a size", () => {
    expect(analyzeModelName("claude-opus-4-5").version).toBe(4.5);
    expect(analyzeModelName("claude-3-5-sonnet-20241022").version).toBe(3.5);
    expect(analyzeModelName("llama-3.3-70b-instruct").version).toBe(3.3);
    const ranks = versionRanks(["claude-opus-4-1", "claude-opus-4-5", "claude-opus-5.5", "claude-haiku-4.5", "gemini-3-pro", "gemini-2.5-pro"]);
    expect(ranks.get("claude-opus-4-1")! < ranks.get("claude-opus-4-5")!).toBe(true);
    expect(ranks.get("claude-opus-4-5")! < ranks.get("claude-opus-5.5")!).toBe(true);
    expect(ranks.get("claude-haiku-4.5")).toBe(0); // alone in its family and tier
    expect(ranks.get("gemini-2.5-pro")! < ranks.get("gemini-3-pro")!).toBe(true);
  });
});

describe("effortRank and chooseEffort", () => {
  it("places effort words by rank, synonyms together, unknown words nowhere", () => {
    expect(effortRank("low")! < effortRank("medium")!).toBe(true);
    expect(effortRank("high")! < effortRank("xhigh")!).toBe(true);
    expect(effortRank("xhigh")! < effortRank("max")!).toBe(true);
    expect(effortRank("Med")).toBe(effortRank("medium"));
    expect(effortRank("extra-high")).toBe(effortRank("xhigh"));
    expect(effortRank("turbo")).toBeNull();
  });

  const claude = ["low", "medium", "high", "xhigh", "max"];
  it("easy picks the lowest sensible, medium medium or high, hard the top of high/xhigh/max", () => {
    expect(chooseEffort("easy", claude)).toBe("low");
    expect(chooseEffort("medium", claude)).toBe("medium");
    expect(chooseEffort("hard", claude)).toBe("max");
    expect(chooseEffort("easy", ["none", "minimal", "low", "medium", "high"])).toBe("minimal");
    expect(chooseEffort("hard", ["low", "medium", "high"])).toBe("high");
    expect(chooseEffort("medium", ["low", "high"])).toBe("high");
    expect(chooseEffort("easy", ["medium", "high"])).toBe("medium");
  });

  it("never goes above what the app lists, never guesses an unknown word, and sets none when the app lists none", () => {
    expect(chooseEffort("hard", ["low", "medium"])).toBe("medium");
    expect(chooseEffort("easy", ["high", "max"])).toBe("high");
    expect(chooseEffort("hard", ["turbo", "ludicrous"])).toBeNull();
    expect(chooseEffort("hard", ["low", "turbo"])).toBe("low");
    expect(chooseEffort("medium", [])).toBeNull();
    expect(chooseEffort("medium", undefined)).toBeNull();
  });

  it("keeps the app's own spelling", () => expect(chooseEffort("hard", ["Low", "HIGH"])).toBe("HIGH"));
});
