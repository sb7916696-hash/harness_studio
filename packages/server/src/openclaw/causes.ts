/**
 * Distinct causes of a failed brain decision (the rules then decide). The vci-router plugin classifies its own failures
 * (openclaw-plugin/vci-router/src/causes.ts); OpenClaw's host only forwards three provider reasons, so the plugin also writes one JSONL
 * record per failure (cause, reason, a hash key of the request, never its text) that this module matches back to the request.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { OpenClawError } from "./client.js";
import { DecisionWireError } from "./decision-wire.js";

export const FAILURE_CAUSES = ["low_confidence", "timeout", "unreachable", "invalid_reply", "unsupported", "circuit_open", "warming_up"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];
export const isCause = (v: unknown): v is FailureCause => typeof v === "string" && (FAILURE_CAUSES as readonly string[]).includes(v);

/** The cause implied by a Gateway/host provider reason (used when the plugin's own record is not available). */
export function causeOfHostReason(reason: string | undefined): FailureCause {
  switch (reason) {
    case "circuit-open": return "circuit_open";
    case "deadline": return "timeout";
    case "unsupported-input": return "unsupported";
    case "invalid-response": return "invalid_reply";
    default: return "unreachable"; // transport, overloaded, retiring, not-configured, credentials, authentication, rate-limited
  }
}

export const requestKey = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** What the plugin was keyed on: the decision state, which is the request cut to the wire's limit (decision-wire.ts buildRouteArgs). */
const MAX_STATE_CHARS = 6000;

/** The newest plugin failure record for `request` at or after `sinceMs`; null when there is none or the file cannot be read. */
export function readPluginCause(file: string | undefined, request: string, sinceMs: number): { cause: FailureCause; workerCode?: string } | null {
  if (file === undefined || file === "") return null;
  try {
    const key = requestKey(request.slice(0, MAX_STATE_CHARS));
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-100);
    for (let i = lines.length - 1; i >= 0; i--) {
      let r: { at?: number; key?: string; cause?: unknown; workerCode?: unknown };
      try { r = JSON.parse(lines[i]!) as typeof r; } catch { continue; } // a torn line is skipped, not fatal
      if (r.key === key && typeof r.at === "number" && r.at >= sinceMs && isCause(r.cause)) {
        return { cause: r.cause, ...(typeof r.workerCode === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(r.workerCode) ? { workerCode: r.workerCode } : {}) };
      }
    }
  } catch { /* no file or a torn line: no record */ }
  return null;
}

/**
 * The distinct cause of a failed decision call, or null when the failure is none of them (config, auth, not_allowed, cancelled, http).
 * `warming_up` is not decided here: the service names a timeout so while the model server is cold (service.ts).
 */
export function causeOfError(err: unknown, plugin: { cause: FailureCause } | null = null): FailureCause | null {
  if (err instanceof DecisionWireError) {
    if (err.code === "unavailable") return plugin?.cause ?? err.pluginCause ?? causeOfHostReason(err.reason);
    return "invalid_reply";
  }
  if (err instanceof OpenClawError) {
    if (err.kind === "timeout") return "timeout";
    if (err.kind === "network") return "unreachable";
    if (err.kind === "protocol") return "invalid_reply";
  }
  return null;
}
