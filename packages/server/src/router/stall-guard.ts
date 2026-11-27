/**
 * A model that hangs must not hold the prompt: if a step's stream gives nothing for too long, it is stopped and reported as an
 * error, and the router's normal fallback gives the step to the next model. Only the time spent waiting for the model counts,
 * never the time the harness takes to run a tool or ask the user.
 */
import type { ProviderEvent } from "@harness-studio/providers";

export interface StallLimits {
  /** A model reached over its provider's API streams as it works, so silence means stuck early. */
  directMs: number;
  /** An agent app that answers through the harness (its text may arrive only at the end). */
  agentMs: number;
  /** An agent that edits files itself works for a long time without printing. */
  actingMs: number;
}

export const DEFAULT_STALL_LIMITS: StallLimits = { directMs: 90_000, agentMs: 150_000, actingMs: 300_000 };

export const STALL_PREFIX = "stopped waiting: ";

export async function* withStallGuard(open: (signal: AbortSignal) => AsyncIterable<ProviderEvent>, signal: AbortSignal, limitMs: number): AsyncGenerator<ProviderEvent> {
  if (!(limitMs > 0)) {
    yield* open(signal);
    return;
  }
  const attempt = new AbortController();
  const onStop = () => attempt.abort();
  if (signal.aborted) attempt.abort();
  signal.addEventListener("abort", onStop, { once: true });
  const iterator = open(attempt.signal)[Symbol.asyncIterator]();
  let finished = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<"stalled">((resolve) => {
        timer = setTimeout(() => resolve("stalled"), limitMs);
      });
      const next = iterator.next();
      let result: IteratorResult<ProviderEvent> | "stalled";
      try {
        result = await Promise.race([next, stalled]);
      } finally {
        clearTimeout(timer);
      }
      if (result === "stalled") {
        // The abandoned read may still fail later; that is expected.
        next.catch(() => undefined);
        attempt.abort();
        yield { type: "error", error: { kind: "invalid_request", detail: STALL_PREFIX + "no output for " + Math.round(limitMs / 1000) + " s" } };
        return;
      }
      if (result.done === true) {
        finished = true;
        return;
      }
      yield result.value;
    }
  } finally {
    signal.removeEventListener("abort", onStop);
    // Never awaited: a hung stream would hang the clean-up too.
    if (!finished) void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}
