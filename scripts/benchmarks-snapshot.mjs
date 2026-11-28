#!/usr/bin/env node
// Writes packages/server/src/benchmarks/snapshot.json: the saved copy of public scores the app starts with before its first
// refresh. Only sources whose terms allow reuse, commercial use included, are shipped; the others are fetched by each user's own
// app. Checked 2026-11-28: LMArena dataset CC BY 4.0, Epoch AI data CC BY 4.0, Aider and Gorilla (BFCL) repositories
// Apache-2.0. Left out: swe-bench.github.io (CC BY-NC 4.0, non-commercial) and livebench.github.io (no licence stated).
// Attribution is in THIRD_PARTY_NOTICES.md. Check the terms again before publishing.
// Run after `npm run build`:  node scripts/benchmarks-snapshot.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { BenchmarkStore } = await import(new URL("../packages/server/dist/benchmarks/store.js", import.meta.url));

const OPEN = ["lmarena", "aider", "epoch-eci", "bfcl", "bfcl-websearch"];

const store = new BenchmarkStore(null);
const result = await store.refresh((url, init) => fetch(url, init), { force: true });
const all = store.data().sources;
const sources = Object.fromEntries(OPEN.filter((id) => all[id] !== undefined).map((id) => [id, all[id]]));
const missing = OPEN.filter((id) => sources[id] === undefined);
if (missing.length > 0) {
  console.error("not written: " + missing.map((id) => id + " (" + (result.errors[id] ?? "no data") + ")").join(", "));
  process.exit(1);
}
const file = path.join(root, "packages", "server", "src", "benchmarks", "snapshot.json");
fs.writeFileSync(file, JSON.stringify({ version: 2, createdAt: new Date().toISOString(), sources, lastAttempt: null }));
console.log("written " + file + ": " + Object.values(sources).reduce((n, s) => n + s.entries.length, 0) + " scores from " + Object.keys(sources).length + " sources");
process.exit(0);
