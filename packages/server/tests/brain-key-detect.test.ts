/**
 * One key, any provider: the first-run brain key is tried against the providers it could belong to,
 * and the first that answers wins. No network: the adapters are fakes.
 */
import { describe, expect, it } from "vitest";
import { detectBrainKey, keyCandidates } from "../src/router/brain-key.js";

describe("keyCandidates", () => {
  const known = ["gemini", "groq", "openrouter", "openai", "anthropic", "deepseek", "opencode", "nvidia", "zai", "mistral"];

  it("asks only the providers a key can belong to, never the others", () => {
    expect(keyCandidates("gsk_abc", known)).toEqual(["groq"]);
    expect(keyCandidates("AIzaSy123", known)).toEqual(["gemini"]);
    expect(keyCandidates("AQ.Ab123", known)).toEqual(["gemini"]);
    expect(keyCandidates("sk-or-v1-abc", known)).toEqual(["openrouter"]);
    expect(keyCandidates("sk-ant-api03-abc", known)).toEqual(["anthropic"]);
    expect(keyCandidates("nvapi-abc", known)).toEqual(["nvidia"]);
    expect(keyCandidates("0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOp", known)).toEqual(["zai"]);
    // A bare sk- key could be several OpenAI-compatible providers.
    expect(keyCandidates("sk-abc", known)).toEqual(["openai", "opencode", "deepseek"]);
  });

  it("asks nobody when the key's shape says nothing, and only the provider the user chose", () => {
    expect(keyCandidates("abcdef0123456789", known)).toEqual([]);
    expect(keyCandidates("abcdef0123456789", known, "mistral")).toEqual(["mistral"]);
    expect(keyCandidates("gsk_abc", known, "mistral")).toEqual(["mistral"]);
  });

  it("drops providers this app does not know", () => {
    expect(keyCandidates("gsk_abc", ["openai"])).toEqual([]);
    expect(keyCandidates("gsk_abc", ["groq"], "does-not-exist")).toEqual([]);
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

  it("says which provider refused the key, and which could not be reached", async () => {
    const result = await detectBrainKey("sk-abc", {
      known: ["openai", "deepseek"],
      adapterFor: (id) => ({ testConnection: async () => ({ ok: false, error: id === "openai" ? "HTTP 401" : "TypeError: fetch failed" }) }),
      nameOf: (id) => (id === "openai" ? "OpenAI" : "DeepSeek"),
    });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringMatching(/^OpenAI refused the key \(HTTP 401\); DeepSeek could not be reached/) });
  });

  it("asks for the provider when the key does not show it", async () => {
    const result = await detectBrainKey("abcdef0123456789", { known: ["openai"], adapterFor: () => { throw new Error("must not be asked"); } });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/Choose the provider in the list/) });
  });
});
