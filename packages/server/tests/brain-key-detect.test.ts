/**
 * One key, any provider: the first-run brain key is tried against the providers it could belong to,
 * and the first that answers wins. No network: the adapters are fakes.
 */
import { describe, expect, it } from "vitest";
import { detectBrainKey, keyCandidates } from "../src/router/brain-key.js";

describe("keyCandidates", () => {
  it("uses the key's prefix to put likely providers first", () => {
    const known = ["gemini", "groq", "openrouter", "openai", "anthropic", "deepseek"];
    expect(keyCandidates("gsk_abc", known).slice(0, 2)).toEqual(["groq", "gemini"]);
    expect(keyCandidates("AIzaSy123", known).slice(0, 2)).toEqual(["gemini", "groq"]);
    expect(keyCandidates("sk-or-v1-abc", known)[0]).toBe("openrouter");
    expect(keyCandidates("sk-ant-api03-abc", known)[0]).toBe("anthropic");
    // A bare sk- key could be several OpenAI-compatible providers.
    expect(keyCandidates("sk-abc", known).slice(0, 2)).toEqual(["openai", "deepseek"]);
  });

  it("never offers a local gateway and drops providers this machine does not know", () => {
    const ids = keyCandidates("gsk_abc", ["groq", "ollama"], "does-not-exist");
    expect(ids).toContain("groq");
    expect(ids).not.toContain("ollama");
    expect(ids).not.toContain("does-not-exist");
  });
});

describe("detectBrainKey", () => {
  it("returns the first provider that accepts the key", async () => {
    const tried: string[] = [];
    const result = await detectBrainKey("sk-or-v1-abc", {
      known: ["openai", "openrouter"],
      adapterFor: (id) => ({
        testConnection: async () => {
          tried.push(id);
          return { ok: id === "openrouter", latencyMs: 3 };
        },
      }),
    });
    expect(result).toEqual({ ok: true, provider: "openrouter", latencyMs: 3 });
    expect(tried).toContain("openrouter");
  });

  it("reports the last error when no provider accepts the key", async () => {
    const result = await detectBrainKey("sk-abc", {
      known: ["openai", "deepseek"],
      adapterFor: () => ({ testConnection: async () => ({ ok: false, error: "HTTP 401" }) }),
    });
    expect(result).toEqual({ ok: false, error: "HTTP 401" });
  });
});
