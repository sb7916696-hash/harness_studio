/**
 * Calibrates the five-level score thresholds (router/levels.ts LEVEL_TABLE) from the real public leaderboards.
 * A real refresh into a temporary directory (never the data dir), a failed source retried up to 3 times a minute
 * apart, then the score distribution of the models that matched confidently in at least two sources, and the
 * thresholds the documented bands (LEVEL_BAND_CUTS) propose from it.
 *
 * The sample is the app's own model catalog: every model id the running harness lists for a provider (GET
 * /api/providers, token in ~/.harness/data/api-token). When the server is not running the curated list below is
 * used instead, which only knows older models and will propose low thresholds. Aliases of one model (the same
 * benchmark row reached through "claude-opus-5-5", "anthropic/claude-opus-5.5", ...) are counted once.
 *
 * A proposal is only marked for use when every OVERALL source answered: a run without lmarena (it can exceed the
 * source deadline) samples only the models the remaining leaderboards share, which shifts the bands. In that case
 * the thresholds are printed as partial and must not be applied.
 *
 * Run from the repo root: npx tsx scripts/calibrate_levels.ts
 * Prints the numbers only; it changes no file. Apply them in LEVEL_TABLE only when the sample is at least
 * MIN_CALIBRATION_SAMPLE models.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BenchmarkStore } from "../packages/server/src/benchmarks/store.js";
import { SOURCES } from "../packages/server/src/benchmarks/sources.js";
import { LEVEL_BAND_CUTS, LEVEL_TABLE, MIN_CALIBRATION_SAMPLE, proposeThresholds, quantile } from "../packages/server/src/router/levels.js";

const TRIES = 3;
const WAIT_MS = 60_000;
/** Fallback sample when the harness is not running: real model ids as vendors and gateways name them, current in 2025. */
const MODEL_IDS = [
  "claude-opus-4-5", "claude-opus-4-1", "claude-opus-4", "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-4-5", "claude-3-7-sonnet", "claude-3-5-sonnet", "claude-3-5-haiku", "claude-3-opus",
  "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-1", "gpt-5-2", "gpt-4-1", "gpt-4-1-mini", "gpt-4o", "gpt-4o-mini", "gpt-4-5", "gpt-oss-120b", "gpt-oss-20b", "o3", "o3-mini", "o4-mini", "o1", "o1-mini",
  "gemini-3-pro", "gemini-2-5-pro", "gemini-2-5-flash", "gemini-2-5-flash-lite", "gemini-2-0-flash", "gemini-2-0-flash-lite", "gemini-1-5-pro", "gemini-1-5-flash",
  "deepseek-v3", "deepseek-v3-1", "deepseek-v3-2", "deepseek-r1", "deepseek-chat",
  "qwen3-coder", "qwen3-max", "qwen3-235b-a22b", "qwen3-32b", "qwen3-30b-a3b", "qwen2-5-max", "qwen2-5-72b-instruct", "qwq-32b",
  "kimi-k2", "glm-4-5", "glm-4-6", "minimax-m2", "grok-4", "grok-3", "grok-3-mini", "grok-code-fast-1",
  "llama-4-maverick", "llama-4-scout", "llama-3-3-70b-instruct", "llama-3-1-405b-instruct", "llama-3-1-70b-instruct", "llama-3-1-8b-instruct",
  "mistral-large", "mistral-medium", "mistral-small", "magistral-medium", "codestral", "devstral-medium", "command-a", "nemotron-ultra-253b", "gemma-3-27b-it", "gemma-3-12b-it", "phi-4",
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "calibrate-levels-"));
const store = BenchmarkStore.inDataDir(dir);
const fetchFn = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => fetch(url, { ...init, headers: { "user-agent": "harness-studio-calibration", ...(init?.headers ?? {}) } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every model id the running harness lists, or null when it cannot be reached (no server, no token). */
async function liveCatalogIds(): Promise<string[] | null> {
  try {
    const tokenFile = path.join(os.homedir(), ".harness", "data", "api-token");
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    if (token === "") return null;
    const headers = { authorization: "Bearer " + token };
    const r = await fetch("http://127.0.0.1:4747/api/providers", { headers, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) return null;
    const body = (await r.json()) as { providers?: Array<{ models?: Array<{ id?: unknown }> }> };
    const ids = new Set<string>();
    for (const p of body.providers ?? []) for (const m of p.models ?? []) if (typeof m.id === "string" && !m.id.includes("*")) ids.add(m.id);
    return ids.size >= 10 ? [...ids] : null;
  } catch {
    return null;
  }
}

console.log("temp dir:", dir);
const lastError: Record<string, string> = {};
for (let round = 1; round <= TRIES; round++) {
  // Not forced: a source that answered is left alone, so only the failed ones are asked again.
  const r = await store.refresh(fetchFn, { attempts: 1, deadlineMs: 300_000 });
  for (const d of SOURCES) {
    if (r.sources[d.id] === undefined) continue;
    if (r.sources[d.id]!.ok) delete lastError[d.id];
    else lastError[d.id] = r.sources[d.id]!.error ?? "failed";
  }
  console.log("round " + round + ": ok=[" + r.refreshed.join(", ") + "] failed=[" + Object.keys(r.errors).join(", ") + "]");
  if (Object.keys(lastError).length === 0 || round === TRIES) break;
  console.log("waiting " + WAIT_MS / 1000 + " s before retrying " + Object.keys(lastError).join(", ") + " ...");
  await sleep(WAIT_MS);
}

console.log("\n== sources ==");
for (const d of SOURCES) {
  const c = store.data().sources[d.id];
  console.log(d.id.padEnd(10), lastError[d.id] === undefined && c !== undefined ? "ok   " : "ERROR", "entries=" + (c?.entries.length ?? 0), "published=" + (c?.publishedAt ?? "n/a"), "kind=" + d.kind, d.meta.overall ? "OVERALL" : "", lastError[d.id] !== undefined ? "error=" + lastError[d.id] : "");
}
// The overall score only counts overall sources, so a proposal built without one of them is not comparable.
const overallMissing = SOURCES.filter((d) => d.meta.overall && lastError[d.id] !== undefined).map((d) => d.id);
if (overallMissing.length > 0) {
  console.log("\nPARTIAL RUN: overall source(s) failed: " + overallMissing.join(", ") + ". The sample and thresholds below are NOT usable; do not apply them.");
}

const liveIds = await liveCatalogIds();
const candidateIds = liveIds ?? MODEL_IDS;
console.log("\n== sample source ==");
console.log(liveIds !== null ? "the running harness's provider catalog (" + liveIds.length + " model ids)" : "the curated fallback list (the server was not reachable; older models only)");

/** One row per real model: aliases reach the same benchmark row, so the row's own name is the identity. */
const canonical = new Map<string, { id: string; score: number; sources: string[] }>();
let singleSource = 0;
let unmatched = 0;
for (const id of candidateIds) {
  const d = store.scoreDetail(id);
  if (d === null) { unmatched++; continue; }
  const sources = [...new Set(d.sources.map((s) => s.id))];
  if (sources.length < 2) { singleSource++; continue; }
  // lmarena has the widest roster, so its name is the most stable identity; otherwise the first source that matched.
  const lmarena = d.sources.find((s) => s.id === "lmarena");
  const key = ((lmarena ?? d.sources[0]!).name).toLowerCase().replace(/[^a-z0-9]/g, "");
  const seen = canonical.get(key);
  if (seen === undefined || id.length < seen.id.length) canonical.set(key, { id, score: d.score, sources });
}
const rows = [...canonical.values()].sort((a, b) => a.score - b.score);

console.log("\n== sample: models matched confidently in at least two sources ==");
console.log("candidate ids: " + candidateIds.length + ", unmatched: " + unmatched + ", matched in one source only: " + singleSource + ", SAMPLE SIZE: " + rows.length);
for (const r of rows) console.log(r.id.padEnd(26), String(r.score).padStart(5), r.sources.join("+"));

const scores = rows.map((r) => r.score);
if (scores.length > 0) {
  console.log("\n== distribution ==");
  console.log("min " + scores[0] + "  P25 " + quantile(scores, 0.25)!.toFixed(1) + "  median " + quantile(scores, 0.5)!.toFixed(1) + "  P75 " + quantile(scores, 0.75)!.toFixed(1) + "  max " + scores.at(-1));
}
const proposed = proposeThresholds(scores);
console.log("\n== thresholds (minScore per level) ==");
console.log("level".padEnd(8), "current".padStart(8), "proposed".padStart(9), "band (share of sample below the edge)");
for (const l of LEVEL_TABLE) {
  const cut = LEVEL_BAND_CUTS.find((c) => c.id === l.id)!;
  console.log(l.label.padEnd(8), String(l.minScore).padStart(8), String(proposed?.[l.id] ?? "n/a").padStart(9), Math.round(cut.below * 100) + "%");
}
if (proposed !== null) {
  const counts = LEVEL_TABLE.map((l, i) => {
    const next = LEVEL_TABLE[i + 1]?.minScore ?? Infinity;
    return l.label + "=" + scores.filter((s) => s >= proposed[l.id] && s < (i + 1 < LEVEL_TABLE.length ? proposed[LEVEL_TABLE[i + 1]!.id] : Infinity)).length + " (old thresholds: " + scores.filter((s) => s >= l.minScore && s < next).length + ")";
  });
  console.log("models per level: " + counts.join(", "));
}
if (overallMissing.length > 0) {
  console.log("\nDO NOT APPLY: the proposal came from a partial source set (" + overallMissing.join(", ") + " missing).");
} else if (rows.length >= MIN_CALIBRATION_SAMPLE) {
  console.log("\nsample is large enough (>= " + MIN_CALIBRATION_SAMPLE + "): apply the proposed thresholds in LEVEL_TABLE.");
} else {
  console.log("\nsample TOO SMALL (" + rows.length + " < " + MIN_CALIBRATION_SAMPLE + "): keep the current thresholds.");
}

fs.rmSync(dir, { recursive: true, force: true });
process.exit(Object.keys(lastError).length === 0 ? 0 : 2);
