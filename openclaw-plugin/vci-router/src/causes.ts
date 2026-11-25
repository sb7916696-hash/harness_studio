import { VciWorkerError } from "./protocol.js";

/**
 * Distinct failure causes of the decision provider. OpenClaw's host contract only carries three provider reasons
 * (transport, unsupported-input, invalid-response), so the legacy `reason` stays exactly as before (backward compatible) and the
 * distinct `cause` travels beside it: as an additive field on the outcome and in the optional diagnostics file the harness reads.
 */
export const FAILURE_CAUSES = [
  "low_confidence",
  "timeout",
  "unreachable",
  "invalid_reply",
  "unsupported",
  "circuit_open",
] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];
export type LegacyReason = "transport" | "unsupported-input" | "invalid-response";

/** The reason every cause had before causes existed (so existing hosts and tests see no change). */
export const LEGACY_REASON: Readonly<Record<FailureCause, LegacyReason>> = {
  low_confidence: "transport",
  timeout: "transport",
  unreachable: "transport",
  invalid_reply: "invalid-response",
  unsupported: "unsupported-input",
  circuit_open: "transport",
};

export function classifyWorkerError(error: VciWorkerError): FailureCause {
  const w = error.workerCode;
  if (error.code === "too-large" || w === "bad_request") {
    return "unsupported";
  }
  if (w === "low_confidence") {
    return "low_confidence";
  }
  if (error.code === "timeout" || w === "timeout") {
    return "timeout";
  }
  if (error.code === "protocol" || w === "invalid_reply") {
    return "invalid_reply";
  }
  // unavailable, crashed, closed, unreachable, model_error (the model service failed): the model could not be used.
  return "unreachable";
}

export type FailureRecord = {
  readonly at: number;
  /** First 16 hex of sha256(state text): lets the harness match a record to its request without the text ever being stored. */
  readonly key: string;
  readonly cause: FailureCause;
  readonly reason: LegacyReason;
  readonly workerCode?: string;
  readonly latencyMs?: number;
};
