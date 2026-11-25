/**
 * Quota in production: where the ledger's figures really come from (nothing is invented; unknown stays unknown).
 *  (a) the provider's documented rate-limit response headers (Anthropic anthropic-ratelimit-*, OpenAI x-ratelimit-*, retry-after),
 *      parsed in packages/providers/src/rate-limit.ts and fed through `onRateLimit` into QuotaLedger.observeRateLimit;
 *  (b) the user's own daily token limit from Routing settings (assumed, labelled as such);
 *  (c) the known windows of the app registry (`quotaWindow`).
 * Class: unit + mock (a stubbed fetch returns the documented headers); no provider was called.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRateLimitHeaders, streamOpenAIStyle } from "@harness-studio/providers";
import { limitFromUserSettings, limitsFromRegistry, QuotaLedger, USER_LIMITS_SUBJECT } from "../src/router/quota-policy.js";
import { APP_REGISTRY } from "../src/desktop-scan.js";

const h = (o: Record<string, string>) => new Headers(o);
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

afterEach(() => vi.unstubAllGlobals());

describe("(a) documented provider headers", () => {
  it("Anthropic: requests/tokens limit, remaining and the RFC 3339 reset time", () => {
    const info = parseRateLimitHeaders(h({
      "anthropic-ratelimit-requests-limit": "50", "anthropic-ratelimit-requests-remaining": "49", "anthropic-ratelimit-requests-reset": "2026-11-25T12:01:00Z",
      "anthropic-ratelimit-tokens-limit": "40000", "anthropic-ratelimit-tokens-remaining": "39000", "anthropic-ratelimit-tokens-reset": "2026-11-25T12:00:30Z",
    }), 200, "anthropic", NOW)!;
    expect(info.requests).toEqual({ limit: 50, remaining: 49, resetAt: Date.UTC(2026, 10, 25, 12, 1, 0) });
    expect(info.tokens).toEqual({ limit: 40000, remaining: 39000, resetAt: Date.UTC(2026, 10, 25, 12, 0, 30) });
  });

  it("OpenAI style: x-ratelimit-* with duration resets (6m0s, 1s, 20ms)", () => {
    const info = parseRateLimitHeaders(h({
      "x-ratelimit-limit-requests": "60", "x-ratelimit-remaining-requests": "59", "x-ratelimit-reset-requests": "1s",
      "x-ratelimit-limit-tokens": "150000", "x-ratelimit-remaining-tokens": "149984", "x-ratelimit-reset-tokens": "6m0s",
    }), 200, "openai-style", NOW)!;
    expect(info.requests).toEqual({ limit: 60, remaining: 59, resetAt: NOW + 1000 });
    expect(info.tokens).toEqual({ limit: 150000, remaining: 149984, resetAt: NOW + 360_000 });
    expect(parseRateLimitHeaders(h({ "x-ratelimit-reset-requests": "20ms", "x-ratelimit-remaining-requests": "1" }), 200, "openai-style", NOW)!.requests!.resetAt).toBe(NOW + 20);
  });

  it("retry-after as seconds and as an HTTP date; no documented header means null (unknown stays unknown)", () => {
    expect(parseRateLimitHeaders(h({ "retry-after": "30" }), 429, "anthropic", NOW)!.retryAfterAt).toBe(NOW + 30_000);
    expect(parseRateLimitHeaders(h({ "retry-after": "Wed, 25 Nov 2026 12:05:00 GMT" }), 429, "openai-style", NOW)!.retryAfterAt).toBe(Date.UTC(2026, 10, 25, 12, 5, 0));
    expect(parseRateLimitHeaders(h({ "content-type": "text/plain", "x-made-up-ratelimit": "5" }), 200, "openai-style", NOW)).toBeNull();
  });

  it("the ledger shows the provider's remaining figure with evidence provider-header, and a 429 with retry-after marks it used up until then", () => {
    const q = new QuotaLedger();
    expect(q.snapshot("model", "m/x", NOW).evidence).toBe("none");
    q.observeRateLimit("model", "m/x", { status: 200, requests: { limit: 50, remaining: 49, resetAt: NOW + 60_000 }, tokens: { remaining: 39000, resetAt: NOW + 30_000 }, observedAt: NOW });
    const s = q.snapshot("model", "m/x", NOW + 1000);
    expect(s).toMatchObject({ evidence: "provider-header", remainingRequests: 49, remainingTokens: 39000, exhausted: false });
    // the figure is dropped when its own reset time passed (no stale "plenty")
    expect(q.snapshot("model", "m/x", NOW + 120_000).remainingRequests).toBeNull();
    q.observeRateLimit("model", "m/y", { status: 429, retryAfterAt: NOW + 30_000, observedAt: NOW });
    expect(q.snapshot("model", "m/y", NOW + 1000)).toMatchObject({ exhausted: true, resetAt: NOW + 30_000 });
    expect(q.snapshot("model", "m/y", NOW + 31_000).exhausted).toBe(false);
    q.observeRateLimit("model", "m/z", { status: 200, requests: { remaining: 0, resetAt: NOW + 10_000 }, observedAt: NOW });
    expect(q.snapshot("model", "m/z", NOW + 1000).exhausted).toBe(true);
  });

  it("an OpenAI-style call with a stubbed response: the hook receives the headers' figures (the adapter call path)", async () => {
    vi.stubGlobal("fetch", async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream", "x-ratelimit-remaining-requests": "7", "x-ratelimit-limit-requests": "10", "x-ratelimit-reset-requests": "2s" } }));
    const seen: Array<{ requests?: { remaining?: number; limit?: number } }> = [];
    const q = new QuotaLedger();
    const events = [];
    for await (const e of streamOpenAIStyle({ model: "m", messages: [{ role: "user", blocks: [{ kind: "text", text: "hi" }] }] } as never, {
      endpoint: "http://stub.invalid/v1/chat/completions", headers: {}, model: "m", signal: new AbortController().signal,
      onRateLimit: (info) => { seen.push(info); q.observeRateLimit("model", "stub/m", info); },
    })) events.push(e);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.requests).toMatchObject({ remaining: 7, limit: 10 });
    expect(q.snapshot("model", "stub/m", Date.now())).toMatchObject({ evidence: "provider-header", remainingRequests: 7 });
  });

  it("a hook that throws never breaks the call", async () => {
    vi.stubGlobal("fetch", async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream", "x-ratelimit-remaining-requests": "7" } }));
    const out = [];
    for await (const e of streamOpenAIStyle({ model: "m", messages: [{ role: "user", blocks: [{ kind: "text", text: "hi" }] }] } as never, {
      endpoint: "http://stub.invalid/v1/chat/completions", headers: {}, model: "m", signal: new AbortController().signal,
      onRateLimit: () => { throw new Error("boom"); },
    })) out.push(e);
    expect(out.some((e) => (e as { type: string }).type === "error")).toBe(false);
  });
});

describe("(b) the user's configured limit", () => {
  it("a daily token limit becomes an assumed 24 h ledger limit; no limit set means nothing is known", () => {
    expect(limitFromUserSettings({ maxTokensPerDay: null })).toBeNull();
    const lim = limitFromUserSettings({ maxTokensPerDay: 100_000 })!;
    expect(lim).toMatchObject({ scope: "account", subject: USER_LIMITS_SUBJECT, maxTokens: 100_000, windowMinutes: 1440, evidence: "assumed" });
    const q = new QuotaLedger();
    q.setLimit(lim);
    q.record("account", USER_LIMITS_SUBJECT, NOW, { requests: 1, tokens: 60_000 });
    expect(q.snapshot("account", USER_LIMITS_SUBJECT, NOW + 1000)).toMatchObject({ evidence: "assumed", remainingTokens: 40_000, exhausted: false });
    q.record("account", USER_LIMITS_SUBJECT, NOW, { requests: 1, tokens: 50_000 });
    expect(q.snapshot("account", USER_LIMITS_SUBJECT, NOW + 1000).exhausted).toBe(true);
    q.clearLimit("account", USER_LIMITS_SUBJECT);
    expect(q.snapshot("account", USER_LIMITS_SUBJECT, NOW + 1000).remainingTokens ?? null).toBeNull();
  });
});

describe("(c) the app registry's known windows", () => {
  it("only apps with a quotaWindow get a limit, keyed by cli id, with no request or token figure invented", () => {
    const lims = limitsFromRegistry(APP_REGISTRY);
    const withWindow = APP_REGISTRY.filter((a) => a.cli !== undefined && a.quotaWindow !== undefined);
    expect(lims).toHaveLength(withWindow.length);
    for (const l of lims) {
      expect(l.scope).toBe("application");
      expect(l.maxRequests).toBeUndefined();
      expect(l.maxTokens).toBeUndefined();
      expect(l.windowMinutes).toBeGreaterThan(0);
    }
    const synthetic = limitsFromRegistry([{ id: "a", cli: "a-cli", quotaWindow: { minutes: 60 } }, { id: "b", cli: "b-cli" }, { id: "c", cli: "c-cli", verified: "2026-11-01", quotaWindow: { minutes: 1440 } }]);
    expect(synthetic.map((l) => [l.subject, l.windowMinutes, l.evidence])).toEqual([["a-cli", 60, "assumed"], ["c-cli", 1440, "app-reported"]]);
  });
});

describe("wiring in the real app (stand-in agents)", () => {
  it("the user's daily limit from Routing settings is in the ledger after a routed turn and counts that turn's tokens; registry windows are there from the start", async () => {
    const { startFlow } = await import("./fixtures/flow-kit.js");
    const f = await startFlow({ brain: "down", agents: [{ id: "codex", model: "a-1", tier: "balanced", mode: "write" }] });
    try {
      const withWindow = limitsFromRegistry(APP_REGISTRY);
      for (const l of withWindow) expect(f.ctx.quota.snapshot("application", l.subject, Date.now()).evidence).not.toBe("none");
      expect(f.ctx.quota.snapshot("account", USER_LIMITS_SUBJECT, Date.now()).evidence).toBe("none");
      f.ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false, limits: () => f.ctx.routerSettings.limits }); // as routes/providers.ts directModelSource does
      f.ctx.routerSettings.setLimits({ maxTokensPerDay: 5_000_000 });
      const id = await f.newSession();
      await f.turn(id, "create a file named hello.txt containing the word hello");
      const s = f.ctx.quota.snapshot("account", USER_LIMITS_SUBJECT, Date.now());
      expect(s.evidence).toBe("assumed");
      // The stand-in CLI agent reports no token counts, so none are counted: unknown usage is never guessed.
      expect(s.remainingTokens).toBe(5_000_000);
    } finally {
      await f.stop();
      f.cleanup();
    }
  }, 60_000);
});
