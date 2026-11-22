/**
 * Live check of the benchmark sources: a real refresh into a temporary directory (never the data dir),
 * then per-source status and sample scoreFor/scoreDetail results.
 * Run from the repo root: npx tsx scripts/bench_refresh_check.ts
 * A source that fails is retried up to 3 times in total, a minute apart, before it is reported failed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BenchmarkStore } from "../packages/server/src/benchmarks/store.js";
import { SOURCES } from "../packages/server/src/benchmarks/sources.js";

const TRIES = 3;
const WAIT_MS = 60_000;
const SAMPLES = ["claude-opus-4-5", "claude-opus-4-6", "claude-sonnet-4-5", "gpt-5", "gpt-5-2", "gemini-2.5-pro", "qwen3-coder", "deepseek-v3"];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-live-"));
const store = BenchmarkStore.inDataDir(dir);
const fetchFn = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => fetch(url, { ...init, headers: { "user-agent": "harness-studio-bench-check", ...(init?.headers ?? {}) } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log("temp dir:", dir);
const lastError: Record<string, string> = {};
const tries: Record<string, number> = {};
for (let round = 1; round <= TRIES; round++) {
  // Not forced: sources that already answered are left alone, so only the failed ones are asked again.
  const r = await store.refresh(fetchFn, { attempts: 1, deadlineMs: 120_000 });
  for (const d of SOURCES) {
    if (r.sources[d.id] === undefined) continue;
    tries[d.id] = (tries[d.id] ?? 0) + 1;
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
  const err = lastError[d.id];
  console.log(
    d.id.padEnd(10), err === undefined && c !== undefined ? "ok   " : "ERROR",
    "tries=" + (tries[d.id] ?? 0),
    "entries=" + (c?.entries.length ?? 0),
    "published=" + (c?.publishedAt ?? "n/a"),
    "kind=" + d.kind,
    c !== undefined ? "metric=" + c.metric : "",
    err !== undefined ? "error=" + err : "",
  );
}

console.log("\n== samples (score = mean percentile of the sources that matched; coding = coding sources weighted x2) ==");
for (const id of SAMPLES) {
  const plain = store.scoreDetail(id);
  const coding = store.scoreDetail(id, { task: "coding" });
  console.log(id.padEnd(18), "scoreFor=" + (store.scoreFor(id) ?? "null"), "coding=" + (coding?.score ?? "null"));
  if (plain === null) {
    console.log("    no source matched confidently");
    continue;
  }
  for (const s of plain.sources) console.log("    " + s.id.padEnd(10), "conf=" + s.confidence, "pct=" + s.percentile, "rating=" + Math.round(s.rating * 1000) / 1000, "as \"" + s.name.slice(0, 70) + "\"");
}

fs.rmSync(dir, { recursive: true, force: true });
process.exit(Object.keys(lastError).length === 0 ? 0 : 2);
