import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { FailureRecord } from "./causes.js";

const MAX_BYTES = 256 * 1024;
const KEEP_LINES = 200;

/** Appends one JSON line; bounded (older lines dropped past 256 KB). Never throws: diagnostics must not break a decision. */
export function appendFailure(file: string, record: FailureRecord): void {
  try {
    appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
    if (statSync(file).size > MAX_BYTES) {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      writeFileSync(file, `${lines.slice(-KEEP_LINES).join("\n")}\n`, "utf8");
    }
  } catch {
    /* best effort */
  }
}
