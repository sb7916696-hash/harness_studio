/** Worker protocol vocabulary (harness docs/vci-brain/WORKER_PROTOCOL.md). */

export const INTENTS = [
  "conversation",
  "code_explanation",
  "code_generation",
  "bug_fix",
  "refactor",
  "repository_analysis",
  "feature_development",
  "testing",
  "documentation",
  "security_review",
  "devops",
  "database",
  "off_scope",
  "unsafe_request",
  "permission_bypass",
  "unclear",
] as const;
export const LEVELS = ["easy", "medium", "hard", "none"] as const;
export const TIMES = ["short", "medium", "long", "none"] as const;
export const UNCLEAR_KINDS = ["ambiguous_request", "conflicting_instructions"] as const;
export const ERROR_CLASSES = [
  "auth",
  "quota_exhausted",
  "rate_limited",
  "busy",
  "billing_required",
  "capability_mismatch",
  "context_limit",
  "other",
] as const;
/** The worker accepts at most eight offered applications (`named` is 0..7). */
export const MAX_APPLICATIONS = 8;
/** The worker rejects request lines above 64 KB. */
export const MAX_REQUEST_LINE_BYTES = 65_536;

export type DecidePayload =
  | {
      readonly task: "route";
      readonly request: string;
      readonly candidates?: readonly { app: string }[];
    }
  | { readonly task: "error"; readonly error: { readonly text: string } };

export type WorkerAnswer = {
  /** The model's validated-by-worker reply object; the provider checks it again. */
  readonly reply: unknown;
  readonly backend?: string;
  readonly model?: string;
  readonly latencyMs?: number;
};

export type WorkerFailureCode =
  /** Missing, never ready, or exited before answering. */
  | "unavailable"
  /** Died after it was ready while a request was in flight; retried once. */
  | "crashed"
  | "timeout"
  /** Not a protocol line, wrong id, or malformed answer. */
  | "protocol"
  /** The worker answered `ok:false`. */
  | "worker-error"
  | "too-large"
  /** Host admission closed while the request waited. */
  | "closed";

export class VciWorkerError extends Error {
  constructor(
    readonly code: WorkerFailureCode,
    /** `error.code` from an `ok:false` answer; a short protocol token, never request text. */
    readonly workerCode?: string,
  ) {
    super(`VCI worker: ${code}${workerCode ? ` (${workerCode})` : ""}`);
  }
}

export type RouteFacts = {
  intent: (typeof INTENTS)[number];
  level: (typeof LEVELS)[number];
  time: (typeof TIMES)[number];
  unclear?: (typeof UNCLEAR_KINDS)[number];
  named?: number | "absent";
};

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRouteReply(reply: unknown): RouteFacts | undefined {
  if (
    !isRecord(reply) ||
    reply.kind !== "route" ||
    !isOneOf(INTENTS, reply.intent) ||
    !isOneOf(LEVELS, reply.level) ||
    !isOneOf(TIMES, reply.time)
  ) {
    return undefined;
  }
  const { unclear, named } = reply;
  if (unclear !== undefined && !isOneOf(UNCLEAR_KINDS, unclear)) {
    return undefined;
  }
  if (
    named !== undefined &&
    named !== "absent" &&
    !(
      typeof named === "number" &&
      Number.isInteger(named) &&
      named >= 0 &&
      named < MAX_APPLICATIONS
    )
  ) {
    return undefined;
  }
  return { intent: reply.intent, level: reply.level, time: reply.time, unclear, named };
}

export function parseErrorReply(reply: unknown): (typeof ERROR_CLASSES)[number] | undefined {
  return isRecord(reply) && reply.kind === "error" && isOneOf(ERROR_CLASSES, reply.class)
    ? reply.class
    : undefined;
}

/** Parses one worker line; returns undefined for anything that is not a JSON object. */
export function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function parseAnswer(line: Record<string, unknown>): WorkerAnswer {
  const { backend, model, latency_ms: latency } = line;
  return {
    reply: line.reply,
    ...(typeof backend === "string" ? { backend: backend.slice(0, 128) } : {}),
    ...(typeof model === "string" ? { model: model.slice(0, 512) } : {}),
    ...(typeof latency === "number" && Number.isFinite(latency) ? { latencyMs: latency } : {}),
  };
}

export function workerErrorCode(line: Record<string, unknown>): string | undefined {
  const error = line.error;
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === "string" && /^[a-z_]{1,32}$/.test(code) ? code : undefined;
}
