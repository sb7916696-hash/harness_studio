/** Every AI app a person can use here is in the model list: a closed window app, and an agent that first needs leave to edit files itself. */
import { afterAll, describe, expect, it } from "vitest";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => { for (const a of apps) await a.app.close(); });

type Row = { id: string; displayName?: string; note?: string; needsDirectAccess?: string };

function withApps(windows: Array<{ id: string; name: string; connected: boolean }>) {
  const t = makeTestApp();
  apps.push(t);
  const agents = [{ agentId: "answers", name: "Answers", state: "connected" }, { agentId: "edits", name: "Edits", state: "connected" }, { agentId: "gone", name: "Gone", state: "failed" }];
  const ways: Record<string, unknown> = { answers: { args: [], transport: "CLI-HEADLESS", id: "--mode plan" }, edits: { args: [], transport: "PTY", id: "terminal" } };
  (t.ctx.connections as unknown as { view: () => unknown }).view = () => agents;
  (t.ctx.connections as unknown as { wayFor: (id: string) => unknown }).wayFor = (id) => ways[id] ?? null;
  (t.ctx.desktop as unknown as { choosableApps: () => unknown }).choosableApps = () => windows;
  const list = async (): Promise<Row[]> => (await t.app.inject({ method: "GET", url: "/api/providers" })).json<{ providers: Array<{ id: string; models: Row[] }> }>().providers.find((p) => p.id === "router")!.models.filter((m) => m.id !== "auto");
  return { t, list };
}

describe("the apps in the model list", () => {
  it("names a closed app and says it is opened when used", async () => {
    const { list } = withApps([{ id: "shut", name: "Shut", connected: false }, { id: "live", name: "Live", connected: true }]);
    const rows = await list();
    expect(rows.find((r) => r.id.endsWith("shut"))).toMatchObject({ displayName: "Shut (its window)", note: "Opened and connected when you use it" });
    expect(rows.find((r) => r.id.endsWith("live"))?.note).toBeUndefined();
    expect(rows.some((r) => r.id.endsWith("gone"))).toBe(false);
  });

  it("marks an agent that edits files itself until the user has allowed it", async () => {
    const { t, list } = withApps([]);
    expect((await list()).map((r) => r.needsDirectAccess)).toEqual([undefined, "edits"]);
    t.ctx.routerSettings.setDirectAccess("edits", true);
    expect((await list()).map((r) => r.needsDirectAccess)).toEqual([undefined, undefined]);
  });

  it("offers the window of that product instead, which needs no such leave", async () => {
    const { list } = withApps([{ id: "edits", name: "Edits", connected: false }]);
    expect((await list()).filter((r) => r.id.endsWith("edits"))).toEqual([expect.objectContaining({ displayName: "Edits (its window)" })]);
  });
});
