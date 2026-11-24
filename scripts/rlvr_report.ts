/**
 * RLVR progress report CLI. Read-only: reads outcomes/outcomes.jsonl, task-state.json and rlvr/trajectories.jsonl from a data dir
 * and writes a Markdown + JSON report. It writes nothing into the data dir.
 *
 *   npx vite-node scripts/rlvr_report.ts --data-dir <dir> [--out <base>] [--min-sample 20] [--windows 7,30] [--format md|json]
 *
 * --out <base> writes <base>.md and <base>.json (a trailing .md/.json on <base> is ignored); without --out the report goes to stdout.
 * Default data dir: HARNESS_DATA_DIR or ~/.harness/data (the harness default). Pass --data-dir explicitly to be sure which data is read.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildProgressReport, loadProgressInputs, renderMarkdown } from "../packages/server/src/rlvr/index.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("usage: rlvr_report.ts [--data-dir DIR] [--out BASE] [--min-sample N] [--windows 7,30] [--format md|json]");
  process.exit(0);
}

const dataDir = path.resolve(arg("data-dir") ?? process.env["HARNESS_DATA_DIR"] ?? path.join(os.homedir(), ".harness", "data"));
const minSample = Number(arg("min-sample") ?? 20);
const windows = (arg("windows") ?? "7,30").split(",").map(Number).filter((n) => Number.isFinite(n) && n > 0);
const format = arg("format") ?? "md";
const out = arg("out");

if (!fs.existsSync(dataDir)) {
  console.error("data dir not found: " + dataDir);
  process.exit(2);
}
console.error("reading (read-only): " + dataDir);

const report = buildProgressReport(loadProgressInputs(dataDir), { minSample: Number.isFinite(minSample) ? minSample : 20, windowDays: windows.length > 0 ? windows : [7, 30] });
const md = renderMarkdown(report);
const json = JSON.stringify(report, null, 2) + "\n";

if (out === undefined) {
  process.stdout.write(format === "json" ? json : md);
} else {
  const base = out.replace(/\.(md|json)$/i, "");
  fs.mkdirSync(path.dirname(path.resolve(base)), { recursive: true });
  fs.writeFileSync(base + ".md", md);
  fs.writeFileSync(base + ".json", json);
  console.error("wrote " + base + ".md and " + base + ".json");
}
