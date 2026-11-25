/**
 * Runs the generic-connector test bed (fake CLIs as real child processes, local Chromium on :4961/:4962, Notepad via an
 * injected UIA driver) and prints the coverage matrix the test wrote. Class: local live. No network, no paid quota.
 *   npx tsx scripts/live/connectors-testbed.ts
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const server = path.resolve(import.meta.dirname, "..", "..", "packages", "server");
const r = spawnSync("npx", ["vitest", "run", "tests/connectors-testbed.test.ts"], { cwd: server, stdio: "inherit", shell: true });
const matrix = path.join(os.tmpdir(), "connectors-matrix.json");
if (fs.existsSync(matrix)) {
  const rows = JSON.parse(fs.readFileSync(matrix, "utf-8")) as Array<{ id: string; mechanismPlanned: string; mechanismAnswered: string; outcome: string; ms: number; status: string }>;
  console.table(rows.map((x) => ({ case: x.id, planned: x.mechanismPlanned, answered: x.mechanismAnswered, outcome: x.outcome, ms: x.ms, status: x.status })));
}
process.exit(r.status ?? 1);
