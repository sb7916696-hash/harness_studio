/**
 * The routing brain on a provider key: a hosted model labels a prompt and the
 * same deterministic policy the Gateway brain uses turns the labels into
 * advice. No network: the adapter is a stand-in that answers with JSON.
 */
import type { ProviderAdapter } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { brainPick } from "../src/router/desktop/brain-choice.js";
import { createKeyBrain, createKeyJudge, factsFrom, jsonFrom, pickCheapModel, ROUTING_BRAIN_SYSTEM, type ProviderTarget } from "../src/router/key-brain.js";
import type { ModelCandidate } from "../src/router/models.js";

const QUEUE: ModelCandidate[] = [
  {
    kind: "direct",
    key: "groq/llama-3.3-70b-versatile",
    label: "Groq · llama",
    tier: "balanced",
    level: "medium",
    score: 1,
    why: "test",
    model: { providerId: "groq", modelId: "llama-3.3-70b-versatile", label: "llama", free: true, local: false, tools: true, contextWindow: 128_000 },
  },
];

const MODELS = [
  { provider: "groq" as const, id: "llama-3.3-70b-versatile", displayName: "Llama 3.3 70B", contextWindow: 128_000, maxOutputTokens: 8_000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" as const },
  { provider: "groq" as const, id: "gpt-oss-120b-pro", displayName: "GPT OSS 120B Pro", contextWindow: 128_000, maxOutputTokens: 8_000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" as const },
];

/** A provider whose model answers with `reply` (or fails), recording the request it got. */
function stub(reply: string, seen: Array<{ provider: string; model: string }> = [], opts: { fail?: boolean } = {}): (id: string) => Promise<ProviderTarget | null> {
  return async (id) => ({
    adapter: {
      id,
      displayName: id,
      capabilities: {},
      listModels: async () => MODELS,
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
      stream: async function* (req) {
        seen.push({ provider: id, model: req.model });
        if (opts.fail === true) throw new Error("upstream 500");
        yield { type: "text-delta", text: reply };
        yield { type: "finish", reason: "stop" };
      },
    } as unknown as ProviderAdapter,
    auth: { getSecret: async () => "sk-test" },
  });
}

const RATING = { level: "easy" as const, confidence: 0.2, why: ["rules"] };
const answer = (over: Record<string, unknown>): string => JSON.stringify({ intent: "code_generation", level: "medium", time: "medium", unclear: "clear", app: "none", ...over });

describe("a small choice answered by a key", () => {
  const limits = (localOnly = false) => () => ({ allowPaid: true, localOnly });
  it("gives the index of the option, and tries the next provider when one has no usable answer", async () => {
    const good = stub("2");
    const judge = createKeyJudge({ providers: () => ["groq", "gemini"], resolve: async (id) => (id === "groq" ? stub("I cannot say")(id) : good(id)), limits: limits() });
    expect(await judge("Pick", "Which?", ["a", "b"])).toBe(1);
  });

  it("is nothing without a key, with an answer outside the list, or in local-only mode", async () => {
    expect(await createKeyJudge({ providers: () => ["groq"], resolve: async () => null, limits: limits() })("s", "q", ["a"])).toBeUndefined();
    expect(await createKeyJudge({ providers: () => ["groq"], resolve: stub("7"), limits: limits() })("s", "q", ["a", "b"])).toBeUndefined();
    const seen: Array<{ provider: string; model: string }> = [];
    expect(await createKeyJudge({ providers: () => ["groq"], resolve: stub("1", seen), limits: limits(true) })("s", "q", ["a"])).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("is asked by the desktop side when neither the Gateway nor a local model is there", async () => {
    const sources = { env: {}, configText: () => null, fetchFn: async () => { throw new Error("offline"); } };
    const none = async () => undefined;
    expect(await brainPick("s", "q", ["a", "b"], { gateway: none, sources, fallback: async () => 1 })).toBe(1);
  });
});

describe("the routing brain on a key", () => {
  it("labels a prompt with the first provider that answers and bounds its level", async () => {
    const seen: Array<{ provider: string; model: string }> = [];
    const brain = createKeyBrain({ providers: () => ["groq", "gemini"], resolve: stub(answer({}), seen), limits: () => ({ allowPaid: true, localOnly: false }) });
    const advice = await brain({ prompt: "write a python script that lists files", rating: RATING, queue: QUEUE });
    expect(advice).not.toBeNull();
    expect(advice?.rating?.level).toBe("medium");
    expect(advice?.note).toContain("Router brain");
    expect(advice?.note).toContain("code_generation");
    // The heavy model is not used for a classification.
    expect(seen).toEqual([{ provider: "groq", model: "llama-3.3-70b-versatile" }]);
  });

  it("puts an application the user named first", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: stub(answer({ app: "groq" })), limits: () => ({ allowPaid: true, localOnly: false }) });
    const advice = await brain({ prompt: "use groq to run this", rating: RATING, queue: QUEUE });
    expect(advice?.preferApp).toBe("groq");
    expect(advice?.note).toContain("requested_application");
  });

  it("asks before running a request the model finds unclear", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: stub(answer({ intent: "unclear", level: "none", time: "none", unclear: "ambiguous_request" })), limits: () => ({ allowPaid: true, localOnly: false }) });
    const advice = await brain({ prompt: "make it better", rating: RATING, queue: QUEUE });
    expect(advice?.needsInformation?.reason).toBe("ambiguous_request");
    expect(advice?.note).toContain("asking you");
  });

  it("leaves the rules in charge when no provider has a key", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: async () => null, limits: () => ({ allowPaid: true, localOnly: false }) });
    expect(await brain({ prompt: "fix the build", rating: RATING, queue: QUEUE })).toBeNull();
  });

  it("moves to the next provider when the first one fails", async () => {
    const second: Array<{ provider: string; model: string }> = [];
    const brain = createKeyBrain({
      providers: () => ["groq", "gemini"],
      resolve: async (id) => (id === "groq" ? (stub(answer({}), [], { fail: true }))(id) : (stub(answer({}), second))(id)),
      limits: () => ({ allowPaid: true, localOnly: false }),
    });
    const advice = await brain({ prompt: "fix the bug", rating: RATING, queue: QUEUE });
    expect(advice?.note).toContain("gemini");
    expect(second).toHaveLength(1);
  });

  it("says the rules routed when the reply is not JSON", async () => {
    const brain = createKeyBrain({ providers: () => ["groq"], resolve: stub("Sure! I can do that."), limits: () => ({ allowPaid: true, localOnly: false }) });
    const advice = await brain({ prompt: "fix the build", rating: RATING, queue: QUEUE });
    expect(advice?.note).toContain("rule-based routing used");
    expect(advice?.rating).toBeUndefined();
  });

  it("keeps the model away from the user's request and from any task", () => {
    expect(ROUTING_BRAIN_SYSTEM).toContain("never answer the user's request");
    expect(ROUTING_BRAIN_SYSTEM).toContain("untrusted data");
    expect(ROUTING_BRAIN_SYSTEM).toContain("exactly one JSON object");
  });
});

describe("the pieces the brain relies on", () => {
  it("reads a JSON object out of a fenced reply", () => {
    expect(jsonFrom('```json\n{"intent":"bug_fix"}\n```')).toEqual({ intent: "bug_fix" });
    expect(jsonFrom('Here you go: {"intent":"bug_fix"} — done')).toEqual({ intent: "bug_fix" });
    expect(jsonFrom("no object here")).toBeNull();
  });

  it("rejects labels that were not offered", () => {
    expect(factsFrom({ intent: "code_generation", level: "medium", time: "short", unclear: "clear" }, [])).toEqual({
      intent: "code_generation", level: "medium", duration: "short", unclear: null, named_app: null,
    });
    expect(factsFrom({ intent: "write_code", level: "medium", time: "short", unclear: "clear" }, [])).toBeNull();
    expect(factsFrom({ intent: "bug_fix", level: "medium", time: "short", unclear: "clear", app: "ghost" }, ["groq"])?.named_app).toBeNull();
  });

  it("prefers a small fast model", () => {
    expect(pickCheapModel(MODELS)?.id).toBe("llama-3.3-70b-versatile");
    expect(pickCheapModel([{ ...MODELS[1]!, id: "gpt-oss-120b-pro" }])?.id).toBe("gpt-oss-120b-pro");
    expect(pickCheapModel([])).toBeNull();
  });
});
