/** What the user sees when a desktop app's free quota is finished: under Auto the next app carries on, at once and by itself. */
import { afterAll, describe, expect, it } from "vitest";
import type { ProviderEvent } from "@harness-studio/providers";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => { for (const a of apps) await a.app.close(); });

type Reply = () => ProviderEvent[];
const says = (text: string): Reply => () => [{ type: "text-delta", text }, { type: "finish", reason: "stop" }] as ProviderEvent[];
const refuses = (window: string): Reply => () => [{ type: "error", error: { kind: "payment_required", detail: "the app refused to answer: its window says \"" + window + "\"" } }] as ProviderEvent[];

async function twoApps(first: Reply) {
  const t = makeTestApp();
  apps.push(t);
  t.ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false, limits: () => t.ctx.routerSettings.limits } as never);
  (t.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
  const asked: string[] = [];
  const windows = [{ id: "first", name: "First" }, { id: "second", name: "Second" }];
  t.ctx.modelRouter.setDesktop({
    // "first" stands on screen, so it is the one that is asked first.
    readyApps: () => windows, openableApps: () => [], visibleApps: async () => new Set(["first"]), view: () => [], setNextTitle: () => undefined,
    choosableApps: () => windows.map((w) => ({ ...w, connected: true })),
    stream: async function* (id: string) { asked.push(id); yield* (id === "first" ? first : says("done by the second app"))(); },
  } as never);
  const ask = async (id: string, content: string): Promise<string> => {
    const had = asked.length;
    await t.app.inject({ method: "POST", url: `/api/sessions/${id}/messages`, payload: { content } });
    type Detail = { status?: string; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> };
    let text = "";
    await expect.poll(async () => {
      const d = (await t.app.inject({ method: "GET", url: `/api/sessions/${id}` })).json<Detail>();
      text = d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "text").map((b) => b.text).join("\n");
      return asked.length > had && text !== "";
    }, { timeout: 8_000 }).toBe(true);
    return text;
  };
  const start = async (modelId: string) => (await t.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: t.workspace, providerId: "router", modelId, mode: "bypass" } })).json<{ id: string }>().id;
  return { t, asked, ask, start };
}

describe("a desktop app whose free quota is finished", () => {
  it.each([
    ["says so as its reply", says("Your free quota was finished!")],
    ["shows it in its window", refuses("Message limit reached")],
  ])("%s: the next app answers, and the first is left alone on the next prompt", async (_how, first) => {
    const { t, asked, ask, start } = await twoApps(first);
    const id = await start("auto");
    const text = await ask(id, "Explain what a binary search does in this project");
    expect(asked).toEqual(["first", "second"]);
    expect(text).toContain("done by the second app");
    expect(text).not.toMatch(/quota|limit/i);
    expect(t.ctx.router.resting().map((r) => r.key.split("/")[0] + ":" + r.state)).toEqual(["first:QUOTA_EXHAUSTED"]);
    await ask(await start("auto"), "Explain what a hash map does in this project");
    expect(asked).toEqual(["first", "second", "second"]);
  });

  it("the user who picked that app by name is told, and pointed to Auto", async () => {
    const { asked, ask, start } = await twoApps(says("Your free quota was finished!"));
    const text = await ask(await start("app:first"), "Explain what a binary search does in this project");
    expect(asked).toEqual(["first"]);
    expect(text).toContain("Choose Auto");
  });
});
