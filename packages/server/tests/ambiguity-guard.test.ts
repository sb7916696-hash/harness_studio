/**
 * Corroboration of an "unclear" label from a routing brain: a plain instruction must never be stopped with a
 * clarifying question just because the classifier misread it (seen live 2026-12-16: "Reply with exactly one word:
 * ready." was labelled ambiguous_request and the turn ran nothing). The request text itself has to read as vague
 * or contradictory. All three brain paths are covered: the key brain, the legacy brain provider and OpenClaw.
 */
import type { ProviderAdapter } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import type { OpenClawServiceDeps, SecretVault } from "../src/openclaw/service.js";
import { OpenClawService } from "../src/openclaw/service.js";
import { looksAmbiguous } from "../src/router/ambiguity.js";
import { createKeyBrain } from "../src/router/key-brain.js";
import { type ProviderTarget } from "../src/router/key-brain.js";
import { ModelRouter, type BrainHook, type ModelCandidate } from "../src/router/models.js";
import { startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";

const PLAIN = "Reply with exactly one word: ready. Do not use any tools.";
const QUEUE: ModelCandidate[] = [
  {
    kind: "direct", key: "groq/llama-3.3-70b-versatile", label: "Groq · llama", tier: "balanced", level: "medium", score: 1, why: "test",
    model: { providerId: "groq", modelId: "llama-3.3-70b-versatile", label: "llama", free: true, local: false, tools: true, contextWindow: 128_000 },
  },
];
const RATING = { level: "easy" as const, confidence: 0.2, why: ["rules"] };
const MODELS = [{ provider: "groq" as const, id: "llama-3.3-70b-versatile", displayName: "Llama 3.3 70B", contextWindow: 128_000, maxOutputTokens: 8_000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" as const }];

describe("looksAmbiguous: whether the request text itself backs an unclear label", () => {
  it.each([
    PLAIN,
    "Fix the crash in src/parser.ts where escaped quotes are dropped",
    "Run the tests and tell me what failed",
    "Add a README section for the install steps",
  ])("a plain or detailed request reads clearly: %j", (text) => {
    expect(looksAmbiguous(text)).toBe(false);
  });

  it.each([
    "make it better",
    "fix it",
    "do the thing",
    "make the stats thing better",
    "update this",
    "clean up that",
    "do something",
    "handle the stuff",
    "run the migration, don't run the migration",
    "try again",
  ])("a vague gesture or a contradiction reads as unclear: %j", (text) => {
    expect(looksAmbiguous(text)).toBe(true);
  });

  it("a long request is taken at its word even if it mentions a vague phrase", () => {
    expect(looksAmbiguous("Refactor the parser so it keeps escaped quotes, then " + "check every edge case in the tokenizer and the error paths ".repeat(6))).toBe(false);
  });
});

describe("the key brain ignores an unclear label the request does not back", () => {
  const target = ((): ((id: string) => Promise<ProviderTarget | null>) => async (id) => ({
    adapter: {
      id, displayName: id, capabilities: {}, listModels: async () => MODELS, testConnection: async () => ({ ok: true, latencyMs: 1 }),
      stream: async function* () {
        yield { type: "text-delta", text: JSON.stringify({ intent: "unclear", level: "none", time: "none", unclear: "ambiguous_request", app: "none" }) };
        yield { type: "finish", reason: "stop" };
      },
    } as unknown as ProviderAdapter,
    auth: { getSecret: async () => "sk-test" },
  }))();

  it("a plain request routes as usual, with the reason in the note", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: target, limits: () => ({ allowPaid: false, localOnly: false }) });
    const advice = await brain({ prompt: PLAIN, rating: RATING, queue: QUEUE });
    expect(advice?.needsInformation).toBeUndefined();
    expect(advice?.note).toMatch(/unclear label ignored/);
  });

  it("a vague request still asks", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: target, limits: () => ({ allowPaid: false, localOnly: false }) });
    const advice = await brain({ prompt: "make it better", rating: RATING, queue: QUEUE });
    expect(advice?.needsInformation?.reason).toBe("ambiguous_request");
  });
});

describe("the legacy brain provider ignores an unclear label the request does not back", () => {
  function brainFor(needsInformation: { reason: string } | null): BrainHook {
    const classification = { intent: "code", level: "easy", confidence: 0.9, timeEstimate: "short", needsInformation, reasoning: "classifier" };
    const adapter = {
      id: "mock", displayName: "Mock", capabilities: {}, listModels: async () => [], testConnection: async () => ({ ok: true, latencyMs: 1 }),
      stream: async function* () {
        yield { type: "text-delta", text: JSON.stringify(classification) };
        yield { type: "finish", reason: "stop" };
      },
    } as unknown as ProviderAdapter;
    const router = new ModelRouter(null as never);
    router.setBrainProvider({ adapter, auth: { getSecret: async () => "k" }, model: { provider: "mock", id: "m", contextWindow: 8_000, maxOutputTokens: 100, supportsVision: false, supportsTools: false, supportsThinking: false, source: "config" } });
    return (router as unknown as { brain: BrainHook }).brain;
  }

  it("a plain request: no question, level still applied", async () => {
    const advice = await brainFor({ reason: "ambiguous_request" })({ prompt: PLAIN, rating: { level: "hard", confidence: 1, why: [] }, queue: [] });
    expect(advice?.needsInformation).toBeUndefined();
    expect(advice?.rating?.level).toBe("easy");
    expect(advice?.note).toMatch(/unclear label ignored/);
  });

  it("a vague request still asks", async () => {
    const advice = await brainFor({ reason: "ambiguous_request" })({ prompt: "fix it", rating: { level: "hard", confidence: 1, why: [] }, queue: [] });
    expect(advice?.needsInformation?.reason).toBe("ambiguous_request");
  });
});

describe("OpenClaw ignores an unclear label the request does not back", () => {
  function serviceFor(g: FakeGateway): OpenClawService {
    let doc: Record<string, unknown> = { openclaw: { enabled: true, useBrain: true, baseUrl: g.url } };
    const secrets = new Map<string, string>([["provider:openclaw", g.token]]);
    const vault: SecretVault = { read: async (k) => secrets.get(k) ?? null, write: async (k, v) => { secrets.set(k, v); }, delete: async (k) => secrets.delete(k) };
    const deps: Partial<OpenClawServiceDeps> = { warmUpOnStart: false };
    return new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault, log: () => undefined, ...deps });
  }

  it("a plain request routes as usual; a vague request still asks", async () => {
    const g = await startFakeGateway({ decide: () => ({ intent: "unclear", level: "none", time: "none", unclear: "ambiguous_request", application: "none" }) });
    try {
      const service = serviceFor(g);
      const plain = await service.advise({ prompt: PLAIN, rating: RATING, queue: QUEUE });
      expect(plain?.needsInformation).toBeUndefined();
      expect(plain?.note).toMatch(/unclear label ignored/);
      const vague = await service.advise({ prompt: "make it better", rating: RATING, queue: QUEUE });
      expect(vague?.needsInformation?.reason).toBe("ambiguous_request");
    } finally {
      await g.close();
    }
  });
});
