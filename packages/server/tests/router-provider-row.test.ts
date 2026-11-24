/** "Universal Router · Auto" must be offered by GET /api/providers so the model picker can choose it (and a session on it can be created). */
import { afterAll, describe, expect, it } from "vitest";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => {
  for (const a of apps) await a.app.close();
});

describe("the router in the provider list", () => {
  it("lists one 'Universal Router' provider with one model, Auto, always connected and needing no key", async () => {
    const t = makeTestApp();
    apps.push(t);
    const res = await t.app.inject({ method: "GET", url: "/api/providers" });
    expect(res.statusCode).toBe(200);
    const rows = res.json<{ providers: Array<{ id: string; displayName: string; status: string; keyHint: string | null; models: Array<{ id: string; displayName?: string; supportsTools: boolean }> }> }>().providers;
    const router = rows.filter((p) => p.id === "router");
    expect(router).toHaveLength(1);
    expect(router[0]).toMatchObject({ displayName: "Universal Router", status: "connected", keyHint: null });
    expect(router[0]!.models).toEqual([expect.objectContaining({ id: "auto", displayName: "Auto", supportsTools: true })]);
  });

  it("a session can be created on router/auto, the entry the picker offers", async () => {
    const t = makeTestApp();
    apps.push(t);
    const created = await t.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: t.workspace, providerId: "router", modelId: "auto", mode: "default" } });
    expect(created.statusCode).toBe(201);
  });
});
