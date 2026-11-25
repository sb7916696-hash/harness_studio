/**
 * Rate-limit headers a provider documents on its HTTP responses, parsed into one shape.
 * Only documented names are read (nothing is guessed); every figure not sent stays `undefined`.
 *
 *  - Anthropic (docs: platform.claude.com/docs/en/api/rate-limits, "Response headers"):
 *    `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}`
 *    (reset = RFC 3339 time) and `retry-after` (seconds).
 *  - OpenAI (developers.openai.com/api/docs/guides/rate-limits): `x-ratelimit-{limit,remaining}-{requests,tokens}` (integers),
 *    `x-ratelimit-reset-{requests,tokens}` (duration such as "6m0s"). Groq and other OpenAI-style gateways use the same names.
 *  - `retry-after` (RFC 9110): seconds, or an HTTP date.
 */
import { parseDurationMs } from "./types.js";

export interface RateLimitInfo {
  provider: "anthropic" | "openai-style";
  status: number;
  requests?: { limit?: number; remaining?: number; resetAt?: number };
  /** Tokens (Anthropic: the most restrictive of input/output/total as the provider reports; OpenAI: total). */
  tokens?: { limit?: number; remaining?: number; resetAt?: number };
  /** Epoch ms from `retry-after`, when sent. */
  retryAfterAt?: number;
  observedAt: number;
}

export type RateLimitHook = (info: RateLimitInfo) => void;

type H = { get(name: string): string | null };
const num = (v: string | null): number | undefined => (v !== null && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const s = num(value);
  if (s !== undefined) return now + s * 1_000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/** Returns null when the response carried none of the documented headers. */
export function parseRateLimitHeaders(headers: H, status: number, kind: RateLimitInfo["provider"], now = Date.now()): RateLimitInfo | null {
  const info: RateLimitInfo = { provider: kind, status, observedAt: now };
  const group = (limit: string, remaining: string, reset: string, resetAs: "rfc3339" | "duration"): { limit?: number; remaining?: number; resetAt?: number } | undefined => {
    const l = num(headers.get(limit));
    const r = num(headers.get(remaining));
    const rv = headers.get(reset);
    let at: number | undefined;
    if (rv !== null) {
      if (resetAs === "rfc3339") {
        const t = Date.parse(rv);
        if (Number.isFinite(t)) at = t;
      } else {
        const ms = parseDurationMs(rv);
        if (ms !== undefined) at = now + ms;
      }
    }
    if (l === undefined && r === undefined && at === undefined) return undefined;
    return { ...(l !== undefined ? { limit: l } : {}), ...(r !== undefined ? { remaining: r } : {}), ...(at !== undefined ? { resetAt: at } : {}) };
  };
  if (kind === "anthropic") {
    const req = group("anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-reset", "rfc3339");
    const tok = group("anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-reset", "rfc3339");
    if (req !== undefined) info.requests = req;
    if (tok !== undefined) info.tokens = tok;
  } else {
    const req = group("x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests", "duration");
    const tok = group("x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens", "duration");
    if (req !== undefined) info.requests = req;
    if (tok !== undefined) info.tokens = tok;
  }
  const ra = parseRetryAfter(headers.get("retry-after"), now);
  if (ra !== undefined) info.retryAfterAt = ra;
  return info.requests === undefined && info.tokens === undefined && info.retryAfterAt === undefined ? null : info;
}

/** Calls the hook (never throws into the request path). */
export function reportRateLimit(hook: RateLimitHook | undefined, headers: H, status: number, kind: RateLimitInfo["provider"]): void {
  if (hook === undefined) return;
  try {
    const info = parseRateLimitHeaders(headers, status, kind);
    if (info !== null) hook(info);
  } catch { /* observing limits never breaks a call */ }
}
