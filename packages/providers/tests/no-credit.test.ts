/** "No credits" and "no plan" are recognised at once in the words of each service, and a service that says nothing is given up on. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postChat, sendFailure } from "../src/sse.js";
import { NO_ANSWER, classifyProviderBody, classifyProviderStatus, formatProviderError } from "../src/types.js";

const kindOf = (status: number, body: string) => classifyProviderBody(classifyProviderStatus(status), body);

describe("a free allowance that is used up", () => {
  it.each([
    "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
    "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going",
  ])("is said in plain words: %s", (detail) => {
    const text = formatProviderError({ kind: "rate_limit", status: 429, detail } as never, { providerId: "openrouter", providerName: "OpenRouter" });
    expect(text).toMatch(/^The free requests on your OpenRouter account are used up/);
    expect(text).not.toMatch(/unlock|subscribe/);
  });
});

describe("an account that cannot be used", () => {
  it.each([
    [402, "Insufficient Balance"],
    [400, "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing."],
    [429, "You exceeded your current quota, please check your plan and billing details."],
    [429, '{"error":{"code":"insufficient_quota"}}'],
    [429, "Your account is in arrears, please recharge."],
    [403, "You have no active subscription."],
    [403, "This model requires a paid plan."],
    [400, "This model is not available on your current plan"],
    [403, "Only available to paid users"],
    [429, "Out of credits"],
    [403, "The monthly spending limit was reached"],
  ])("HTTP %i %s", (status, body) => {
    expect(kindOf(status, body)).toBe("payment_required");
  });

  it.each([
    [429, "Rate limit reached for model x on tokens per minute (TPM): Limit 8000. Please try again in 7.6s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing", "rate_limit"],
    [429, "Too many requests, slow down", "rate_limit"],
    [401, "Invalid API key", "auth"],
    [400, "unknown field balance", "invalid_request"],
    [503, "The plan could not be loaded", "overloaded"],
  ])("but not HTTP %i %s", (status, body, kind) => {
    expect(kindOf(status, body)).toBe(kind);
  });

  it("is told in one plain sentence with what to do", () => {
    const plan = formatProviderError({ kind: "payment_required", status: 403, detail: '{"error":{"message":"This model requires a paid plan."}}' }, { providerName: "Acme" });
    expect(plan).toContain("Your Acme account has no plan for this model (HTTP 403). This model requires a paid plan.");
    expect(plan).toContain("another provider");
    expect(formatProviderError({ kind: "payment_required", status: 402, detail: "Insufficient Balance" }, { providerName: "Acme" })).toContain("Insufficient credits on Acme");
  });
});

describe("a service that says nothing", () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
  });
  const silent = async (): Promise<string> => {
    const server = http.createServer(() => undefined);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  };

  it("is given up on in time, with a reason", async () => {
    const real = await silent();
    const go = globalThis.fetch;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => go(real, init));
    const failure = await postChat("https://api.example.com/chat", {}, {}, new AbortController().signal, 200).catch(sendFailure);
    expect(failure).toMatchObject({ kind: "network" });
    expect((failure as { detail: string }).detail).toContain(NO_ANSWER);
  });

  it("on this computer may take as long as it needs, until the user stops it", async () => {
    const url = await silent();
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 600);
    await expect(postChat(url, {}, {}, stop.signal, 100)).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeGreaterThan(500);
  });
});
