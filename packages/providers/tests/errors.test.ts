import { describe, expect, it } from "vitest";
import {
  classifyProviderBody,
  classifyProviderStatus,
  formatProviderError,
  parseRetryAfterMs,
  ProviderRequestError,
} from "../src/types.js";

describe("classifyProviderStatus", () => {
  it("maps auth statuses", () => {
    expect(classifyProviderStatus(401)).toBe("auth");
    expect(classifyProviderStatus(403)).toBe("auth");
  });

  it("maps rate limiting", () => {
    expect(classifyProviderStatus(429)).toBe("rate_limit");
  });

  it("maps payment required (402)", () => {
    expect(classifyProviderStatus(402)).toBe("payment_required");
  });

  it("maps network timeouts", () => {
    expect(classifyProviderStatus(408)).toBe("network");
    expect(classifyProviderStatus(504)).toBe("network");
  });

  it("maps invalid requests (4xx)", () => {
    for (const s of [400, 404, 405, 413, 422]) {
      expect(classifyProviderStatus(s)).toBe("invalid_request");
    }
  });

  it("maps server overload (5xx)", () => {
    for (const s of [500, 502, 503]) {
      expect(classifyProviderStatus(s)).toBe("overloaded");
    }
  });

  it("falls back to unknown", () => {
    expect(classifyProviderStatus(418)).toBe("unknown");
  });
});

describe("classifyProviderBody", () => {
  it("detects context overflow regardless of base kind", () => {
    expect(classifyProviderBody("invalid_request", "prompt is too long: 100 > 50")).toBe(
      "context_overflow",
    );
    expect(classifyProviderBody("auth", "context_length_exceeded")).toBe("context_overflow");
  });

  it("promotes overloaded only from invalid_request (not auth)", () => {
    expect(classifyProviderBody("invalid_request", "model is overloaded due to high demand")).toBe(
      "overloaded",
    );
    expect(classifyProviderBody("auth", "high demand")).toBe("auth");
  });

  it("keeps the status kind when body adds nothing", () => {
    expect(classifyProviderBody("network", "unrelated").valueOf() === "network").toBe(true);
  });

  it("promotes insufficient-credit payloads to payment_required", () => {
    expect(classifyProviderBody("unknown", '{"error":{"message":"Insufficient credits."}}')).toBe(
      "payment_required",
    );
    expect(classifyProviderBody("invalid_request", "You exceeded your current quota")).toBe(
      "payment_required",
    );
  });
});

describe("formatProviderError", () => {
  const body = JSON.stringify({
    error: {
      message: "Insufficient credits. This account never purchased credits.",
      code: 402,
      metadata: {
        limit_source: "openrouter_credits",
        remedy_hint: "Add credits at https://openrouter.ai/settings/credits",
      },
    },
  });

  it("turns a 402 payload into an actionable message", () => {
    const text = formatProviderError(
      { kind: "payment_required", status: 402, detail: body },
      { providerId: "openrouter", providerName: "OpenRouter" },
    );
    expect(text).toContain("Insufficient credits on OpenRouter");
    expect(text).toContain('"(free)"');
    expect(text).toContain("https://openrouter.ai/settings/credits");
    expect(text).not.toContain('{"error"');
  });

  it("falls back to the provider billing page when the body has no URL", () => {
    const text = formatProviderError(
      { kind: "payment_required", status: 402, detail: "quota exhausted" },
      { providerId: "openai", providerName: "OpenAI" },
    );
    expect(text).toContain("https://platform.openai.com/settings/organization/billing");
  });

  it("keeps the <detail> (<kind>) shape for other errors", () => {
    expect(
      formatProviderError({ kind: "rate_limit", detail: "slow down" }, { providerName: "OpenAI" }),
    ).toBe("slow down (rate_limit)");
  });
});

describe("parseRetryAfterMs", () => {
  it("parses second values", () => {
    expect(parseRetryAfterMs("3")).toBe(3000);
    expect(parseRetryAfterMs("0")).toBe(0);
  });

  it("parses HTTP dates into a non-negative delay", () => {
    const ms = parseRetryAfterMs(new Date(Date.now() + 5000).toUTCString());
    expect(ms). greaterThanOrEqual(0);
    expect(ms).toBeLessThanOrEqual(6000);
  });

  it("returns undefined for missing or garbage", () => {
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
    expect(parseRetryAfterMs("soon")).toBeUndefined();
  });
});

describe("ProviderRequestError", () => {
  it("carries the mapped error", () => {
    const err = new ProviderRequestError({ kind: "rate_limit", status: 429, retryAfterMs: 2000, detail: "slow down" });
    expect(err.providerError.kind).toBe("rate_limit");
    expect(err.message).toBe("slow down");
  });
});
