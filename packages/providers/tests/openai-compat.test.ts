import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatAdapter, freeLabel } from "../src/adapters/openai-compat.js";
import type { ProviderAuthContext } from "../src/types.js";

function ctxWithKey(key: string | null): ProviderAuthContext {
  return { getSecret: async () => key };
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAICompatAdapter.listModels", () => {
  it("imports the live catalogue and labels zero-cost models \"(free)\"", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResponse({
        data: [
          {
            id: "vendor/paid-model",
            name: "Paid Model",
            context_length: 200000,
            pricing: { prompt: "0.000003", completion: "0.000015" },
          },
          {
            id: "vendor/free-model",
            name: "Free Model",
            context_length: 128000,
            pricing: { prompt: "0", completion: "0" },
          },
          { id: "vendor/flag-free", name: "Flag Free", free: true },
        ],
      }),
    ));

    const adapter = new OpenAICompatAdapter({
      profile: { name: "gateway", baseUrl: "https://gateway.example/v1" },
    });
    const models = await adapter.listModels(ctxWithKey("sk-test"));

    expect(models.map((m) => m.id)).toEqual([
      "vendor/paid-model",
      "vendor/free-model",
      "vendor/flag-free",
    ]);
    const paid = models[0]!;
    expect(paid.displayName).toBe("Paid Model");
    expect(paid.inputCostPerMTok).toBeCloseTo(3);
    expect(paid.outputCostPerMTok).toBeCloseTo(15);
    expect(paid.source).toBe("discovered");

    expect(models[1]!.displayName).toBe("Free Model (free)");
    expect(models[2]!.displayName).toBe("Flag Free (free)");
    expect(models[1]!.contextWindow).toBe(128000);
  });

  it("falls back to the placeholder when no key is stored for a remote gateway", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new OpenAICompatAdapter({
      profile: { name: "deepseek", baseUrl: "https://api.deepseek.com/v1", contextWindow: 128000 },
    });
    const models = await adapter.listModels(ctxWithKey(null));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("deepseek/*");
    expect(models[0]!.source).toBe("config");
    expect(models[0]!.contextWindow).toBe(128000);
  });

  it("keeps the placeholder when the endpoint fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }));

    const adapter = new OpenAICompatAdapter({
      profile: { name: "local", baseUrl: "http://127.0.0.1:1234/v1" },
    });
    const models = await adapter.listModels(ctxWithKey(null));

    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("local/*");
  });

  it("freeLabel does not double-suffix", () => {
    expect(freeLabel("Thing")).toBe("Thing (free)");
    expect(freeLabel("Thing (free)")).toBe("Thing (free)");
  });
});
