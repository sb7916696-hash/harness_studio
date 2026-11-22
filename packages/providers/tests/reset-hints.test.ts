/**
 * When a provider says its limit resets, that time is read from what it sent: rate-limit headers
 * and the error body. Nothing is assumed here; with no hint the answer is undefined.
 */
import { describe, expect, it } from "vitest";
import { expectOk } from "../src/sse.js";
import { ProviderRequestError, parseDurationMs, parseResetAt } from "../src/types.js";

const headers = (h: Record<string, string>) => new Headers(h);
const now = Date.UTC(2026, 10, 9, 12, 0, 0);

describe("duration notation", () => {
  it("reads the units OpenAI-style headers use", () => {
    expect(parseDurationMs("6m0s")).toBe(360_000);
    expect(parseDurationMs("1h2m3s")).toBe(3_723_000);
    expect(parseDurationMs("20ms")).toBe(20);
    expect(parseDurationMs("1.5s")).toBe(1_500);
    expect(parseDurationMs("2d")).toBe(172_800_000);
    expect(parseDurationMs("soon")).toBeUndefined();
  });
});

describe("reset time from the provider's own words", () => {
  it("OpenAI / Groq: a duration from now in the reset headers; the later window wins", () => {
    expect(parseResetAt(headers({ "x-ratelimit-reset-requests": "1s", "x-ratelimit-reset-tokens": "6m0s" }), "", now)).toBe(now + 360_000);
  });

  it("Anthropic: an RFC 3339 time", () => {
    const at = "2026-11-09T12:30:00Z";
    expect(parseResetAt(headers({ "anthropic-ratelimit-tokens-reset": at }), "", now)).toBe(Date.parse(at));
  });

  it("OpenRouter: epoch milliseconds; also epoch seconds", () => {
    expect(parseResetAt(headers({ "x-ratelimit-reset": String(now + 90_000) }), "", now)).toBe(now + 90_000);
    expect(parseResetAt(headers({ "x-ratelimit-reset": String(Math.floor((now + 90_000) / 1000)) }), "", now)).toBe(Math.floor((now + 90_000) / 1000) * 1000);
  });

  it("the body's 'try again in …'", () => {
    expect(parseResetAt(headers({}), "Rate limit reached. Please try again in 2m30.5s.", now)).toBe(now + 150_500);
  });

  it("says nothing when the provider said nothing, and ignores times already past", () => {
    expect(parseResetAt(headers({}), "boom", now)).toBeUndefined();
    expect(parseResetAt(headers({ "anthropic-ratelimit-tokens-reset": "2020-01-01T00:00:00Z" }), "", now)).toBeUndefined();
  });
});

describe("a failed request carries the reset time", () => {
  it("expectOk puts resetAt on the error", async () => {
    const res = new Response("Rate limit reached for requests. Please try again in 45s.", { status: 429, headers: { "x-ratelimit-reset-requests": "45s" } });
    let caught: unknown;
    try {
      await expectOk(res, "failed");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    const err = (caught as ProviderRequestError).providerError;
    expect(err.kind).toBe("rate_limit");
    expect(err.status).toBe(429);
    expect(err.resetAt).toBeGreaterThan(Date.now() + 30_000);
    expect(err.resetAt).toBeLessThan(Date.now() + 60_000);
  });

  it("no hint, no resetAt", async () => {
    let caught: unknown;
    try {
      await expectOk(new Response("nope", { status: 500 }), "failed");
    } catch (e) {
      caught = e;
    }
    expect((caught as ProviderRequestError).providerError.resetAt).toBeUndefined();
  });
});
