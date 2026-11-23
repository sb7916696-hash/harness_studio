/** Phase 7: typed benchmark records, evidence status, cache migration, new sources (fake fetch), per-capability levels. No network. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BenchmarkStore } from "../src/benchmarks/store.js";
import { BenchmarkRecordSchema, EVIDENCE_STATUSES, OUTDATED_AFTER_DAYS, buildRecords, effectiveStatus, freshnessOf, migrateCache, providerOf, reage } from "../src/benchmarks/records.js";
import { SOURCES, parseTerminalBench, browsergymModel, livebenchName } from "../src/benchmarks/sources.js";
import { deriveCapabilityLevels, levelResolver, RELIABILITY_MIN_N } from "../src/router/levels.js";
import { computeReliability, modelReliability } from "../src/outcomes/reliability.js";
import type { BenchmarkSource, FetchLike } from "../src/benchmarks/types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-rec-"));
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 22);

/* ------------------------------------------------------------------ fixtures */

const tbPayload = (rows: Array<{ rank: number; model: string; agent: string; acc: number; date: string }>): string => {
  const body = rows.map((r) => JSON.stringify({ id: "x", leaderboard_id: "l", rank: r.rank, metadata: { date: r.date, model_org: { label: "Org" }, model_display: { label: r.model }, agent_display: { label: r.agent }, reasoning_effort: "high" }, metrics: { accuracy: r.acc, n_trials: 330, accuracy_ci95_half_width: 2.5 } })).join(",");
  const payload = "{\"title\":\"Terminal-Bench 4.1\",\"rows\":[" + body + "]}";
  return "<html><script>self.__next_f.push([1," + JSON.stringify(payload) + "])</script></html>";
};

const BFCL_CSV = [
  "Rank,Overall Acc,Model,Model Link,Web Search Acc,Organization",
  "1,77.47%,Claude-Opus-4-5-20251101 (FC),http://x,84.50%,Anthropic",
  "2,60.00%,Claude-Opus-4-5-20251101 (Prompt),http://x,N/A,Anthropic",
  "3,50.00%,GPT-5 (FC),http://x,70.00%,OpenAI",
  "4,20.00%,Llama-3.1-8B (FC),http://x,N/A,Meta",
].join("\n");

const LB_CSV = "model,zebra_puzzle,spatial,logic_with_navigation,theory_of_mind,code_generation,code_completion\nclaude-opus-4-5-20251101-thinking-64k-high-effort,90,80,70,60,78,80\ngpt-5-high,50,40,30,20,60,50\n";

function fakeFetch(extra: Record<string, () => unknown> = {}): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const text = (t: string) => ({ ok: true, status: 200, json: async () => JSON.parse(t) as unknown, text: async () => t });
    for (const [k, v] of Object.entries(extra)) if (url.includes(k)) { const r = v(); return typeof r === "string" ? text(r) : { ok: true, status: 200, json: async () => r, text: async () => JSON.stringify(r) }; }
    if (url.includes("gorilla.cs.berkeley.edu")) return text(BFCL_CSV);
    if (url.includes("tbench.ai")) return { ok: true, status: 200, json: async () => ({}), text: async () => tbPayload([{ rank: 1, model: "Claude Opus 4.5", agent: "Terminus", acc: 60, date: "2026-11-01" }, { rank: 2, model: "GPT-5", agent: "Codex", acc: 40, date: "2026-10-01" }, { rank: 3, model: "GPT-5", agent: "Other", acc: 30, date: "2026-10-02" }]) };
    if (url.includes("api.github.com")) return text(JSON.stringify([{ name: "table_2026_06_25.csv" }]));
    if (url.includes("categories_")) return text(JSON.stringify({ Reasoning: ["zebra_puzzle", "spatial", "logic_with_navigation", "theory_of_mind"] }));
    if (url.includes("table_")) return text(LB_CSV);
    if (url.includes("api/spaces")) return text(JSON.stringify({ siblings: [{ rfilename: "results/GenericAgent-GPT-5/webarena.json" }, { rfilename: "results/GenericAgent-GPT-5/workarena-l1.json" }, { rfilename: "results/GenericAgent-Claude-3.5-Sonnet/webarena.json" }] }));
    if (url.includes("browsergym-leaderboard/raw")) {
      const agent = /results\/([^/]+)\//.exec(url)![1]!;
      return text(JSON.stringify([{ agent_name: agent, score: agent.includes("GPT") ? 40 : 20, std_err: 1, date_time: "2025-08-07 21:09:16", followed_evaluation_protocol: "Yes", reproducible: "Yes" }]));
    }
    if (url.includes("openrouter.ai")) return text(JSON.stringify({ data: [
      { id: "anthropic/claude-opus-4.5", context_length: 1_000_000, benchmarks: { artificial_analysis: { intelligence_index: 70, coding_index: 65, agentic_index: 60 } } },
      { id: "openai/gpt-5", context_length: 400_000, benchmarks: { artificial_analysis: { intelligence_index: 60, coding_index: 50, agentic_index: null } } },
      { id: "meta-llama/llama-3.1-8b-instruct", context_length: 8_000, benchmarks: { artificial_analysis: { intelligence_index: 10, coding_index: 5, agentic_index: 2 } } },
    ] }));
    throw new Error("fetch failed");
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const refreshed = async () => {
  const dir = tmp();
  const store = BenchmarkStore.inDataDir(dir, () => T0);
  const f = fakeFetch();
  const r = await store.refresh(f, { attempts: 1, retryDelayMs: 0 });
  return { dir, store, f, r };
};

/* --------------------------------------------------------------------- tests */

describe("record schema and evidence status", () => {
  it("every record of a refresh validates against the typed schema and carries the required fields", async () => {
    const { store } = await refreshed();
    const recs = store.records();
    expect(recs.length).toBeGreaterThan(10);
    for (const r of recs) {
      expect(BenchmarkRecordSchema.safeParse(r).success).toBe(true);
      for (const k of ["model", "provider", "benchmark", "metric", "score", "sourceUrl", "retrievedAt", "evaluationConfig", "evidenceQuality", "freshness", "status"] as const) expect(r[k]).toBeDefined();
      expect(EVIDENCE_STATUSES).toContain(r.status);
    }
    const bfcl = recs.find((r) => r.sourceId === "bfcl" && r.model === "Claude-Opus-4-5-20251101")!;
    expect(bfcl).toMatchObject({ benchmark: "Berkeley Function Calling Leaderboard", benchmarkVersion: "V4", provider: "Anthropic", providerBasis: "source", score: 77.47, status: "VERIFIED", capability: "tool-calling" });
    expect(bfcl.evaluationConfig).toContain("mode=FC");
    expect(bfcl.retrievedAt).toBe(new Date(T0).toISOString());
  });

  it("a relayed or declared number is REPORTED, never VERIFIED", async () => {
    const { store } = await refreshed();
    for (const r of store.records().filter((x) => x.sourceId.startsWith("openrouter-"))) {
      expect(r.status).toBe("REPORTED");
      expect(["secondary-relay", "declared"]).toContain(r.evidenceQuality);
    }
  });

  it("a record older than the limit reads OUTDATED, and ageing happens without a refresh", () => {
    const f = freshnessOf("2026-01-01", T0, T0);
    expect(f.state).toBe("stale");
    expect(effectiveStatus("VERIFIED", f)).toBe("OUTDATED");
    expect(effectiveStatus("ESTIMATED", f)).toBe("ESTIMATED");
    expect(effectiveStatus("UNKNOWN", f)).toBe("UNKNOWN");
    const src: BenchmarkSource = { id: "aider", sourceUrl: "u", datasetUrl: "d", retrievedAt: T0, publishedAt: "2026-11-01", metric: "m", fields: [], slice: "s", entries: [{ name: "x", rating: 1 }] };
    const rec = buildRecords({ aider: src }, T0)[0]!;
    expect(rec.status).toBe("VERIFIED");
    const later = reage(rec, T0 + (OUTDATED_AFTER_DAYS + 30) * DAY);
    expect(later.status).toBe("OUTDATED");
    expect(later.statusBeforeAging).toBe("VERIFIED");
  });

  it("a source with no date is aged from its retrieval date", () => {
    expect(freshnessOf(null, T0, T0 + 10 * DAY)).toMatchObject({ basis: "retrieved", state: "fresh" });
  });

  it("provider comes from the source when it states one, is inferred (and labelled) otherwise, else unknown", () => {
    expect(providerOf("x", "Acme")).toEqual({ provider: "Acme", basis: "source" });
    expect(providerOf("claude-opus-4-5")).toEqual({ provider: "Anthropic", basis: "inferred" });
    expect(providerOf("zzz-model")).toEqual({ provider: "unknown", basis: "unknown" });
  });
});

describe("cache migration (version 1 to 2)", () => {
  it("adds provenance and records to an old cache file and rewrites it once", () => {
    const dir = tmp();
    const file = path.join(dir, "benchmarks", "cache.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const v1 = {
      version: 1,
      sources: {
        aider: { id: "aider", sourceUrl: "u", datasetUrl: "d", retrievedAt: T0, publishedAt: "2026-11-01", metric: "m", fields: [], slice: "s", kind: "coding", entries: [{ name: "gpt-5", rating: 80 }] },
        mystery: { id: "mystery", sourceUrl: "u2", datasetUrl: "d2", retrievedAt: T0, metric: "m", fields: [], slice: "s", entries: [{ name: "foo", rating: 1 }] },
      },
      lastAttempt: null,
    };
    fs.writeFileSync(file, JSON.stringify(v1));
    const store = BenchmarkStore.inDataDir(dir, () => T0);
    expect(store.data().version).toBe(2);
    expect(store.data().migratedFrom).toBe(1);
    expect(store.data().sources["aider"]!.meta).toMatchObject({ benchmarkName: "Aider polyglot", status: "VERIFIED", capability: "coding" });
    // nothing of the old data was lost
    expect(store.data().sources["aider"]!.entries).toEqual([{ name: "gpt-5", rating: 80 }]);
    // a source that is not registered is UNKNOWN, never trusted
    expect(store.records().find((r) => r.sourceId === "mystery")!.status).toBe("UNKNOWN");
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { version: number; records: unknown[] };
    expect(onDisk.version).toBe(2);
    expect(onDisk.records.length).toBe(2);
    // the calibrated overall score still reads the old source
    expect(store.scoreFor("gpt-5")).not.toBeNull();
  });

  it("returns null for a foreign or torn file", () => {
    expect(migrateCache({ version: 9 }, T0)).toBeNull();
    expect(migrateCache("x", T0)).toBeNull();
    expect(migrateCache({ version: 1, sources: null }, T0)).toBeNull();
  });
});

describe("sources", () => {
  it("every registered source declares provenance", () => {
    for (const d of SOURCES) {
      expect(d.meta.benchmarkName.length).toBeGreaterThan(0);
      expect(EVIDENCE_STATUSES).toContain(d.meta.status);
    }
    // the calibrated overall score is built from exactly the five original sources
    expect(SOURCES.filter((d) => d.meta.overall).map((d) => d.id).sort()).toEqual(["aider", "epoch-eci", "livebench", "lmarena", "swe-bench"].sort());
  });

  it("a refresh with the fake fetch stores every new source and reports per-source results", async () => {
    const { r, store } = await refreshed();
    // lmarena/aider/swe-bench/epoch fail in the fake (not routed): they fail alone, the rest are stored
    for (const id of ["bfcl", "bfcl-websearch", "terminal-bench", "livebench-reasoning", "browsergym-webarena", "browsergym-workarena-l1", "openrouter-aa-intelligence", "openrouter-aa-coding", "openrouter-aa-agentic", "openrouter-context"]) {
      expect(r.sources[id]?.ok, id).toBe(true);
      expect(store.data().sources[id]!.entries.length).toBeGreaterThan(0);
    }
    expect(r.errors["lmarena"]).toBeDefined();
  });

  it("parses Terminal-Bench rows from the page's data payload, keeping the best row per model with its agent config", async () => {
    const parsed = parseTerminalBench(tbPayload([{ rank: 1, model: "A", agent: "x", acc: 10, date: "2026-11-01" }]));
    expect(parsed.title).toBe("Terminal-Bench 4.1");
    expect(parsed.rows[0]!.metrics["accuracy"]).toBe(10);
    expect(() => parseTerminalBench("<html>no data</html>")).toThrow(/no data payload/);
    const { store } = await refreshed();
    const gpt = store.data().sources["terminal-bench"]!.entries.find((e) => e.name === "GPT-5")!;
    expect(gpt.rating).toBe(40);
    expect(gpt.detail?.evaluationConfig).toContain("agent=Codex");
    expect(store.data().sources["terminal-bench"]!.meta!.status).toBe("REPORTED");
  });

  it("BFCL: the FC/Prompt suffix is a mode, not a different model; N/A rows are skipped", async () => {
    const { store } = await refreshed();
    const ws = store.data().sources["bfcl-websearch"]!.entries;
    expect(ws.map((e) => e.name).sort()).toEqual(["Claude-Opus-4-5-20251101", "GPT-5"]);
    expect(store.data().sources["bfcl"]!.entries.find((e) => e.name === "Claude-Opus-4-5-20251101")!.rating).toBe(77.47);
  });

  it("helpers: browsergym agent names and livebench effort names", () => {
    expect(browsergymModel("GenericAgent-Claude-3.5-Sonnet")).toEqual({ scaffold: "GenericAgent", model: "Claude-3.5-Sonnet" });
    expect(livebenchName("claude-opus-4-5-20251101-thinking-64k-high-effort")).toBe("claude-opus-4-5-20251101 (thinking-64k-high-effort)");
  });

  it("a failing new source keeps the others and the old data", async () => {
    const { store, dir } = await refreshed();
    const before = store.data().sources["bfcl"]!.entries.length;
    const broken = fakeFetch({ "gorilla.cs.berkeley.edu": () => "Rank,Foo\n1,2" });
    const r = await store.refresh(broken, { force: true, attempts: 1, retryDelayMs: 0 });
    expect(r.sources["bfcl"]!.ok).toBe(false);
    expect(r.sources["bfcl"]!.error).toMatch(/unexpected BFCL columns/);
    expect(store.data().sources["bfcl"]!.entries.length).toBe(before);
    expect(r.sources["terminal-bench"]!.ok).toBe(true);
    expect(BenchmarkStore.inDataDir(dir, () => T0).data().sources["bfcl"]!.entries.length).toBe(before);
  });
});

describe("per-capability scores", () => {
  /** A store whose sources say: model "alpha" is top at coding (HIGH+) but bottom at browser tasks. */
  function capStore() {
    const dir = tmp();
    const mk = (id: string, ratings: Array<[string, number]>, extra: Partial<BenchmarkSource> = {}): BenchmarkSource => ({
      id, sourceUrl: "u:" + id, datasetUrl: "d", retrievedAt: T0, publishedAt: "2026-11-10", metric: "m", fields: [], slice: "s", entries: ratings.map(([name, rating]) => ({ name, rating })), ...extra,
    });
    const names = (hi: string, lo: string): Array<[string, number]> => [[hi, 95], ["m1", 70], ["m2", 60], ["m3", 50], ["m4", 40], [lo, 10]];
    const sources = {
      "aider": mk("aider", names("alpha", "beta")),
      "terminal-bench": mk("terminal-bench", names("alpha", "beta")),
      "browsergym-webarena": mk("browsergym-webarena", names("beta", "alpha")),
      "bfcl": mk("bfcl", names("alpha", "beta")),
      // popularity: a huge token share for alpha must never become capability
      "openrouter-rankings": mk("openrouter-rankings", names("alpha", "beta"), { meta: { benchmarkName: "OpenRouter rankings", capability: "popularity", status: "REPORTED", evidenceQuality: "secondary-relay", evaluationConfig: "token share", overall: false } }),
      "old-reasoning": mk("old-reasoning", names("alpha", "beta"), { publishedAt: "2025-01-01", meta: { benchmarkName: "Old", capability: "reasoning", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "x", overall: false } }),
    };
    fs.mkdirSync(path.join(dir, "benchmarks"), { recursive: true });
    fs.writeFileSync(path.join(dir, "benchmarks", "cache.json"), JSON.stringify({ version: 1, sources, lastAttempt: null }));
    return BenchmarkStore.inDataDir(dir, () => T0);
  }

  it("a model can be HIGH+ at coding and LOW at browser tasks; unmeasured capabilities have no level", () => {
    const store = capStore();
    const caps = store.capabilityScores("alpha");
    expect(caps.coding!.score).toBeGreaterThanOrEqual(80);
    expect(caps.browser!.score).toBeLessThan(10);
    expect(caps["tool-calling"]!.score).toBeGreaterThanOrEqual(80);
    expect(caps.research).toBeUndefined();
    const lv = deriveCapabilityLevels("alpha", { capabilities: (id) => Object.fromEntries(Object.entries(store.capabilityScores(id)).map(([k, v]) => [k, { score: v.score, sources: v.sources.map((s) => s.id), status: v.status, stale: v.stale }])) });
    expect(["max", "extra"]).toContain(lv.coding.level);
    expect(lv.browser.level).toBe("low");
    expect(lv.coding.basis).toBe("benchmark");
    expect(lv.browser.basis).toBe("benchmark");
    for (const c of ["research", "long-context", "reliability"] as const) {
      expect(lv[c]).toMatchObject({ level: null, basis: "none", unmeasured: true });
    }
  });

  it("popularity never counts, an unknown model has no capability levels, and a name says nothing", () => {
    const store = capStore();
    expect(Object.keys(store.capabilityScores("alpha")).sort()).toEqual(["browser", "coding", "reasoning", "tool-calling"].sort());
    expect(store.records().some((r) => r.sourceId === "openrouter-rankings")).toBe(false);
    const lv = deriveCapabilityLevels("claude-opus-9-ultra-pro", {});
    expect(Object.values(lv).every((x) => x.unmeasured && x.level === null)).toBe(true);
  });

  it("evidence that is all OUTDATED is flagged stale and loses to a current source", () => {
    const store = capStore();
    const r = store.capabilityScores("alpha").reasoning!;
    expect(r.stale).toBe(true);
    expect(r.status).toBe("OUTDATED");
    expect(deriveCapabilityLevels("alpha", { capabilities: () => ({ reasoning: { score: r.score, sources: ["old-reasoning"], status: r.status, stale: true } }) }).reasoning).toMatchObject({ stale: true, evidence: "OUTDATED" });
  });

  it("the calibrated overall score ignores the capability-only sources", () => {
    const store = capStore();
    // only aider is an overall source here: alpha is its top model
    expect(store.scoreDetail("alpha")!.sources.map((s) => s.id)).toEqual(["aider"]);
    expect(store.scoreFor("alpha")).toBe(100);
  });

  it("scoring reads the cache only: no fetch happens per prompt", async () => {
    const { store, f } = await refreshed();
    const n = f.calls.length;
    for (let i = 0; i < 20; i++) { store.scoreFor("gpt-5"); store.capabilityScores("claude-opus-4-5"); store.matches("gpt-5"); }
    expect(f.calls.length).toBe(n);
  });

  it("the resolver reports reliability from verified outcomes only once there is enough evidence", () => {
    const now = Date.now();
    const outcomes = Array.from({ length: 12 }, (_, i) => ({ id: "o" + i, at: now - i * 1000, app: "a", model: "M1", via: "direct", intent: "fix", level: "easy", result: i === 0 ? "fail" : "pass", outcome: i === 0 ? -1 : 1, errorClass: i === 0 ? "bad-output" : "none", durationMs: 1, verified: true } as const));
    const idx = computeReliability(outcomes as never, now);
    const rel = modelReliability(idx.rows, "m1")!;
    expect(rel.effectiveN).toBeGreaterThanOrEqual(RELIABILITY_MIN_N);
    levelResolver.configureCapabilities({ reliability: (id) => modelReliability(idx.rows, id) });
    const r = levelResolver.resolveCapabilities("m1").reliability;
    expect(r).toMatchObject({ basis: "outcomes", unmeasured: false });
    expect(r.level).not.toBeNull();
    expect(levelResolver.resolveCapabilities("never-seen").reliability.unmeasured).toBe(true);
    levelResolver.configureCapabilities({});
    expect(modelReliability(idx.rows, "never-seen")).toBeNull();
  });
});
