import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterAdapter } from "../src/adapters/openrouter.js";
import type { ProviderAuthContext } from "../src/types.js";

function authContext(key: string): ProviderAuthContext {
  return { getSecret: async () => key };
}

describe("OpenRouterAdapter.listModels", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("labels zero-cost models once and keeps router prices unknown", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "vendor/model:free",
              name: "Vendor: Model (free)",
              context_length: 128000,
              pricing: { prompt: "0", completion: "0" },
            },
            {
              id: "openrouter/auto",
              name: "Auto Router",
              context_length: 2000000,
              pricing: { prompt: "-1", completion: "-1" },
            },
            {
              id: "vendor/paid",
              name: "Vendor: Paid",
              context_length: 200000,
              pricing: { prompt: "0.000001", completion: "0.000002" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const models = await new OpenRouterAdapter().listModels(authContext("test-key"));
    const byId = new Map(models.map((m) => [m.id, m]));

    expect(byId.get("vendor/model:free")?.displayName).toBe("Vendor: Model (free)");
    expect(byId.get("vendor/paid")?.displayName).toBe("Vendor: Paid");
    expect(byId.get("vendor/paid")?.inputCostPerMTok).toBe(1);

    // Routers bill at the routed model's price: never "(free)", never negative.
    const auto = byId.get("openrouter/auto");
    expect(auto?.displayName).toBe("Auto Router");
    expect(auto?.inputCostPerMTok).toBeUndefined();
    expect(auto?.outputCostPerMTok).toBeUndefined();
  });
});
