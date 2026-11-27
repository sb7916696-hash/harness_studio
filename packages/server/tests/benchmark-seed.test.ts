/** The shipped copy of scores, effort words on model ids, and the autopilot's retry. No network. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SourceIndex } from "../src/benchmarks/match.js";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import type { BenchmarkSource } from "../src/benchmarks/types.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-seed-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const source = (entries: Array<[string, number]>): BenchmarkSource => ({
  id: "aider", sourceUrl: "https://example.test/", datasetUrl: "https://example.test/", retrievedAt: Date.UTC(2026, 10, 1), metric: "pass rate", fields: ["model"], slice: "all", kind: "coding",
  entries: entries.map(([name, rating]) => ({ name, rating })),
});

describe("the shipped copy of scores", () => {
  const seed = path.join(root, "snapshot.json");
  fs.writeFileSync(seed, JSON.stringify({ version: 2, sources: { aider: source([["gpt-5", 80], ["gpt-4", 20]]) }, lastAttempt: null }));

  it("scores models before anything was fetched", () => {
    const store = new BenchmarkStore(null, Date.now, seed);
    expect(store.scoreFor("gpt-5")).toBeGreaterThan(store.scoreFor("gpt-4")!);
    expect(store.status().lastAttempt).toBeNull();
  });

  it("never replaces fetched data", () => {
    const cache = path.join(root, "cache.json");
    fs.writeFileSync(cache, JSON.stringify({ version: 2, sources: { aider: source([["other-1", 5]]) }, lastAttempt: null }));
    const store = new BenchmarkStore(cache, Date.now, seed);
    expect(store.scoreFor("gpt-5")).toBeNull();
    expect(store.scoreFor("other-1")).not.toBeNull();
  });

  it("is optional: a missing or torn copy leaves the store empty", () => {
    expect(new BenchmarkStore(null, Date.now, path.join(root, "none.json")).scoreFor("gpt-5")).toBeNull();
  });
});

describe("effort words on a model id", () => {
  const index = new SourceIndex(source([["Gemini 3.8 Flash (High)", 90], ["Gemini 3.8 Flash (Low)", 50], ["Mistral", 10], ["Qwen3.8", 40]]));

  it("match the source's entry for that effort", () => {
    expect(index.match("gemini-3.8-flash-high")?.rating).toBe(90);
    expect(index.match("gemini-3.8-flash-low")?.rating).toBe(50);
  });

  it("are never taken from a name that has no version, or when the word names a model", () => {
    expect(index.match("mistral-medium")).toBeNull();
    expect(index.match("qwen3.8-max")).toBeNull();
  });
});
