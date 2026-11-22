/**
 * Calibrates the five-level score thresholds (router/levels.ts LEVEL_TABLE) from the real public leaderboards.
 * A real refresh into a temporary directory (never the data dir), a failed source retried up to 3 times a minute
 * apart, then the score distribution of real model ids that matched confidently in at least two sources, and the
 * thresholds the documented bands (LEVEL_BAND_CUTS) propose from it.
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
/** Real model ids as vendors and gateways name them. Ids no source lists confidently are simply not in the sample. */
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

console.log("temp dir:", dir);
const lastError: Record<string, string> = {};
for (let round = 1; round <= TRIES; round++) {
  // Not forced: a source that answered is left alone, so only the failed ones are asked again.
  const r = await store.refresh(fetchFn, { attempts: 1, deadlineMs: 120_000 });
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
  console.log(d.id.padEnd(10), lastError[d.id] === undefined && c !== undefined ? "ok   " : "ERROR", "entries=" + (c?.entries.length ?? 0), "published=" + (c?.publishedAt ?? "n/a"), "kind=" + d.kind, lastError[d.id] !== undefined ? "error=" + lastError[d.id] : "");
}

const rows: Array<{ id: string; score: number; sources: string[] }> = [];
let singleSource = 0;
let unmatched = 0;
for (const id of MODEL_IDS) {
  const d = store.scoreDetail(id);
  if (d === null) { unmatched++; continue; }
  if (new Set(d.sources.map((s) => s.id)).size < 2) { singleSource++; continue; }
  rows.push({ id, score: d.score, sources: d.sources.map((s) => s.id) });
}
rows.sort((a, b) => a.score - b.score);

console.log("\n== sample: models matched confidently in at least two sources ==");
console.log("candidate ids: " + MODEL_IDS.length + ", unmatched: " + unmatched + ", matched in one source only: " + singleSource + ", SAMPLE SIZE: " + rows.length);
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
console.log(rows.length >= MIN_CALIBRATION_SAMPLE ? "\nsample is large enough (>= " + MIN_CALIBRATION_SAMPLE + "): apply the proposed thresholds in LEVEL_TABLE." : "\nsample TOO SMALL (" + rows.length + " < " + MIN_CALIBRATION_SAMPLE + "): keep the current thresholds.");

fs.rmSync(dir, { recursive: true, force: true });
process.exit(Object.keys(lastError).length === 0 ? 0 : 2);
