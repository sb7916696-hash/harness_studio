/**
 * RLVR dataset export CLI. Read-only on the data dir; writes only into --out. Nothing is trained, no server or model is started.
 *
 *   npx tsx scripts/rlvr/export_dataset.ts --data-dir DIR --out OUTDIR [--origin real|mock] [--salt S] [--dev 0.1] [--heldout 0.1]
 *        [--include-infra] [--min-margin 0.2] [--eval-set scripts/live/eval_set.json] [--eval-set scripts/live/eval_set_extra.json] [--dry-run] [--json]
 *
 * Default data dir: HARNESS_DATA_DIR or ~/.harness/data. Default out: <data-dir>/rlvr/exports/<datasetId>. The out dir must not be inside a git
 * repository (rows contain redacted prompts). --dry-run prints the counts report without writing. Schema: docs/engineering/RLVR_DATASET_SCHEMA.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportFromDataDir, loadEvalRequests, renderExportReport, writeExport } from "../../packages/server/src/session/rlvr-export.js";

const args = process.argv.slice(2);
const all = (name: string): string[] => args.flatMap((a, i) => (a === "--" + name && args[i + 1] !== undefined ? [args[i + 1]!] : []));
const arg = (name: string): string | undefined => all(name)[0];
const flag = (name: string): boolean => args.includes("--" + name);

if (flag("help") || args.includes("-h")) {
  console.log("usage: export_dataset.ts [--data-dir DIR] [--out DIR] [--origin real|mock] [--salt S] [--dev F] [--heldout F] [--include-infra] [--min-margin M] [--eval-set FILE]... [--dry-run] [--json]");
  process.exit(0);
}
const dataDir = path.resolve(arg("data-dir") ?? process.env["HARNESS_DATA_DIR"] ?? path.join(os.homedir(), ".harness", "data"));
if (!fs.existsSync(dataDir)) { console.error("data dir not found: " + dataDir); process.exit(2); }
console.error("reading (read-only): " + dataDir);

const evalFiles = all("eval-set");
const defaults = [path.resolve("scripts/live/eval_set.json"), path.resolve("scripts/live/eval_set_extra.json")];
const evalRequests = loadEvalRequests(evalFiles.length > 0 ? evalFiles : defaults);
const num = (n: string): number | undefined => (arg(n) === undefined ? undefined : Number(arg(n)));
const result = exportFromDataDir(dataDir, {
  ...(arg("salt") !== undefined ? { salt: arg("salt")! } : {}),
  ...(num("dev") !== undefined ? { devFraction: num("dev")! } : {}),
  ...(num("heldout") !== undefined ? { heldoutFraction: num("heldout")! } : {}),
  ...(num("min-margin") !== undefined ? { minMargin: num("min-margin")! } : {}),
  includeInfra: flag("include-infra"), evalRequests, origin: arg("origin") ?? "unlabelled",
});
process.stdout.write(flag("json") ? JSON.stringify(result.report, null, 2) + "\n" : renderExportReport(result.report));
if (flag("dry-run")) { console.error("dry run: nothing written"); process.exit(0); }
const out = arg("out") ?? path.join(dataDir, "rlvr", "exports", result.report.datasetId);
console.error("wrote " + writeExport(out, result));
