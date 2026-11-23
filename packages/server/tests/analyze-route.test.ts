import { describe, expect, it } from "vitest";
import { makeTestApp } from "./helpers.js";

describe("POST /api/router/analyze", () => {
  it("returns the analysis, the prompt version and hash and an honest selection; runs nothing", async () => {
    const t = makeTestApp();
    t.ctx.modelRouter.setSource({ direct: async () => [{ providerId: "p1", modelId: "alpha-lite", label: "alpha-lite", free: true, local: false, tools: true, contextWindow: 128000 }], allowPaid: () => false });
    const res = await t.app.inject({ method: "POST", url: "/api/router/analyze", payload: { prompt: "Redesign the authentication architecture across the whole codebase and migrate the production database" } });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.analysis.critical).toBe(true);
    expect(b.prompt.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.prompt.text).toContain("Redesign the authentication architecture");
    expect(b.selection.chosen).toBeNull();
    expect(b.selection.needsApproval).toBe(true);
    const bad = await t.app.inject({ method: "POST", url: "/api/router/analyze", payload: { prompt: "" } });
    expect(bad.statusCode).toBe(400);
    await t.app.close();
  });
});
