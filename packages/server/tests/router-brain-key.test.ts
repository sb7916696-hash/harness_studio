/**
 * The Universal Router's brain key over HTTP: until a key is saved the router is locked and every
 * Routing setting is unusable; posting a key that the provider accepts stores it and unlocks them;
 * deleting it locks the router again. `mock` answers testConnection without a network.
 */
import { describe, expect, it } from "vitest";
import type { ProviderAdapter } from "@harness-studio/providers";
import { ModelRouter, type BrainHook } from "../src/router/models.js";
import { makeTestApp } from "./helpers.js";

describe("the router brain key", () => {
  it("starts locked, unlocks only after the provider accepts the key, and locks again when removed", async () => {
    const test = makeTestApp();
    try {
      const before = (await test.app.inject({ method: "GET", url: "/api/router" })).json() as { brainProvider: string | null; brainLocked: boolean };
      expect(before.brainProvider).toBeNull();
      expect(before.brainLocked).toBe(true);

      // The key is tried without being stored: asking to test changes nothing.
      const tested = await test.app.inject({ method: "POST", url: "/api/router/brain/test", payload: { provider: "mock", key: "test-key-1234" } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toMatchObject({ ok: true });
      expect(((await test.app.inject({ method: "GET", url: "/api/router" })).json() as { brainLocked: boolean }).brainLocked).toBe(true);

      const unlocked = await test.app.inject({ method: "POST", url: "/api/router/brain", payload: { provider: "mock", key: "test-key-1234" } });
      expect(unlocked.statusCode).toBe(200);
      expect(unlocked.json()).toMatchObject({ brainProvider: "mock", brainLocked: false });

      const after = (await test.app.inject({ method: "GET", url: "/api/router" })).json() as { brainProvider: string | null; brainLocked: boolean };
      expect(after).toMatchObject({ brainProvider: "mock", brainLocked: false });

      const removed = await test.app.inject({ method: "DELETE", url: "/api/router/brain" });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toMatchObject({ brainProvider: null, brainLocked: true });
    } finally {
      await test.app.close();
    }
  });

  it("refuses a value that is clearly not a key, and stays locked", async () => {
    const test = makeTestApp();
    try {
      const short = await test.app.inject({ method: "POST", url: "/api/router/brain", payload: { provider: "mock", key: "abc" } });
      expect(short.statusCode).toBe(400);
      expect(((await test.app.inject({ method: "GET", url: "/api/router" })).json() as { brainLocked: boolean }).brainLocked).toBe(true);
    } finally {
      await test.app.close();
    }
  });

  it("reads a classification that says needsInformation: null as nothing to ask, and a level it does not know as no change", async () => {
    const classification = { intent: "code", level: "none", confidence: 0.9, timeEstimate: "short", needsInformation: null, reasoning: "one clear word" };
    const adapter = {
      id: "mock",
      displayName: "Mock",
      capabilities: {},
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
      stream: async function* () {
        yield { type: "text-delta", text: JSON.stringify(classification) };
        yield { type: "finish", reason: "stop" };
      },
    } as unknown as ProviderAdapter;
    const router = new ModelRouter(null as never);
    router.setBrainProvider({ adapter, auth: { getSecret: async () => "k" }, model: { provider: "mock", id: "m", contextWindow: 8_000, maxOutputTokens: 100, supportsVision: false, supportsTools: false, supportsThinking: false, source: "config" } });
    const brain = (router as unknown as { brain: BrainHook }).brain;
    const advice = await brain({ prompt: "Reply with exactly one word: PONG", rating: { level: "easy", confidence: 1, why: [] }, queue: [] });
    // Presence is what asks the user: null must not count as a question (it used to crash the turn).
    expect(advice?.needsInformation).toBeUndefined();
    // "none" is not a level: the rules' rating stands, so the turn still routes.
    expect(advice?.rating).toBeUndefined();
  });
});
