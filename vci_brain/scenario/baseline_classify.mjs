// Runs the REAL deterministic classifier (packages/server/src/router/availability.ts, built to dist) over error records
// and prints its answer for each one. Used as the baseline the learned model must be compared with, and as a check
// of the dataset's labels. Input on stdin: a JSON array of {kind, status, detail, retryAfterMs, resetAt, providerId}.
// Output on stdout: a JSON array of {cls, state, scope, basis} (cls is null when the router sees no availability problem).
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../../packages/server/dist/router/availability.js");
const { classifyUnavailable } = await import(pathToFileURL(dist).href);

let input = "";
for await (const chunk of process.stdin) input += chunk;
const records = JSON.parse(input);
const NAMES = { AUTH: "auth", QUOTA_EXHAUSTED: "quota_exhausted", RATE_LIMITED: "rate_limited", BUSY: "busy", BILLING_REQUIRED: "billing_required", CAPABILITY_MISMATCH: "capability_mismatch", CONTEXT_LIMIT: "context_limit" };
const now = Date.now();
const out = records.map((r) => {
  const u = classifyUnavailable({ kind: r.kind, status: r.status, detail: r.detail, retryAfterMs: r.retryAfterMs, resetAt: r.resetAt !== undefined ? now + r.resetAt : undefined }, now, r.providerId);
  return u === null ? { cls: null } : { cls: NAMES[u.state] ?? null, state: u.state, scope: u.scope ?? null, basis: u.basis ?? null };
});
process.stdout.write(JSON.stringify(out));
