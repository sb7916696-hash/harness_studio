import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { FAILURE_CAUSES, type FailureRecord } from "./causes.js";

const MAX_BYTES = 256 * 1024;
const KEEP_LINES = 200;

const CAUSES: ReadonlySet<string> = new Set(FAILURE_CAUSES);
const REASONS: ReadonlySet<string> = new Set(["transport", "unsupported-input", "invalid-response"]);

/**
 * Rebuilds the record from known-safe fields only: nothing a caller adds (request text, prompts, model output) can reach the file.
 * `workerCode` must be a short protocol token; anything else is dropped. Returns null when the record is not well formed.
 */
export function sanitizeFailure(record: FailureRecord): FailureRecord | null {
  if (!CAUSES.has(record.cause) || !REASONS.has(record.reason)) return null;
  if (!Number.isFinite(record.at) || !/^[0-9a-f]{16}$/.test(record.key)) return null;
  const code = typeof record.workerCode === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(record.workerCode) ? record.workerCode : undefined;
  const latency = typeof record.latencyMs === "number" && Number.isFinite(record.latencyMs) ? Math.max(0, Math.round(record.latencyMs)) : undefined;
  return {
    at: record.at,
    key: record.key,
    cause: record.cause,
    reason: record.reason,
    ...(code !== undefined ? { workerCode: code } : {}),
    ...(latency !== undefined ? { latencyMs: latency } : {}),
  };
}

/** Appends one JSON line; bounded (older lines dropped past 256 KB). Never throws: diagnostics must not break a decision. */
export function appendFailure(file: string, record: FailureRecord): void {
  try {
    const clean = sanitizeFailure(record);
    if (clean === null) return;
    appendFileSync(file, `${JSON.stringify(clean)}\n`, "utf8");
    if (statSync(file).size > MAX_BYTES) {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      writeFileSync(file, `${lines.slice(-KEEP_LINES).join("\n")}\n`, "utf8");
    }
  } catch {
    /* best effort */
  }
}
