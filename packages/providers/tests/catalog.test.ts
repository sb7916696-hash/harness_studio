import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultRegistry } from "../src/index.js";
import { ZaiAdapter } from "../src/adapters/zai.js";
import {
  applyCatalogOverrides,
  catalogForProvider,
  loadStaticCatalog,
  secretKeyFor,
} from "../src/registry.js";

describe("loadStaticCatalog", () => {
  it("loads and validates every bundled entry", () => {
    const catalog = loadStaticCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(10);
    for (const entry of catalog) {
      expect(entry.provider).toBeDefined();
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.contextWindow).toBeGreaterThanOrEqual(0);
      expect(entry.source).toBe("catalog");
    }
  });

  it("holds only Anthropic's models, newest first: the rest come live with a key", () => {
    const catalog = loadStaticCatalog();
    expect(new Set(catalog.map((m) => m.provider))).toEqual(new Set(["anthropic"]));
    expect(catalog.slice(0, 4).map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  });

  it("has no mock provider or model in the app", () => {
    expect(loadStaticCatalog().some((m) => /mock/i.test(m.id))).toBe(false);
    expect(createDefaultRegistry().list().some((a) => /mock/i.test(String(a.id)))).toBe(false);
  });
});

describe("catalogForProvider", () => {
  it("filters by provider", () => {
    const anthropic = catalogForProvider("anthropic", loadStaticCatalog());
    expect(anthropic.every((m) => m.provider === "anthropic")).toBe(true);
    expect(anthropic.map((m) => m.id)).toContain("claude-sonnet-5-5");
  });
});

describe("applyCatalogOverrides", () => {
  it("patches an existing entry and marks it source:config", () => {
    const base = loadStaticCatalog();
    const out = applyCatalogOverrides(base, "anthropic", [
      { model: "claude-sonnet-5-5", contextWindow: 123456 },
    ]);
    const patched = out.find((m) => m.id === "claude-sonnet-5-5");
    expect(patched?.contextWindow).toBe(123456);
    expect(patched?.source).toBe("config");
    expect(out.length).toBe(base.length);
  });

  it("inserts unknown models as config entries", () => {
    const base = catalogForProvider("ollama", []);
    expect(base).toHaveLength(0);
    const out = applyCatalogOverrides(catalogForProvider("ollama", loadStaticCatalog()), "ollama", [
      { model: "mistral:latest", supportsTools: true },
    ]);
    const inserted = out.find((m) => m.id === "mistral:latest");
    expect(inserted?.source).toBe("config");
    expect(inserted?.supportsTools).toBe(true);
  });
});

describe("Z.ai's models", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("come live with a key, and there are none without one", async () => {
    const adapter = new ZaiAdapter();
    expect(await adapter.listModels({ getSecret: async () => null })).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "glm-live" }, {}] }), { status: 200 })));
    const models = await adapter.listModels({ getSecret: async () => "key" });
    expect(models.map((m) => m.id)).toEqual(["glm-live"]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    expect(await adapter.listModels({ getSecret: async () => "bad" })).toEqual([]);
  });
});

describe("secretKeyFor", () => {
  it("uses the provider:<id> vault convention", () => {
    expect(secretKeyFor("openai")).toBe("provider:openai");
    expect(secretKeyFor("anthropic")).toBe("provider:anthropic");
  });
});
