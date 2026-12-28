/** "Turn everything on" (router/everything-on.ts): done with the router's key, whatever was left off or unanswered before. */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultRegistry } from "@harness-studio/providers";
import type { FoundCliAgent } from "../src/agents.js";
import { appUseView, setAppUse, type ScanSource } from "../src/router/app-use.js";
import { everythingIsOn, turnEverythingOn } from "../src/router/everything-on.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const made: TestApp[] = [];
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { for (const a of made) await a.app.close(); });

const cli = (id: string): FoundCliAgent => ({ id, name: id, path: "C:\\bin\\" + id + ".exe", acp: false, ready: true });
const FOUND = [cli("claude-code"), cli("opencode"), cli("crush")];
const scan: ScanSource = { finished: () => true, agents: () => FOUND };
const NOTHING = { findApps: false, connectApps: false, desktopApps: false, agentsEdit: false, screenControl: false };

/** A computer where the first-start page was passed with everything off, and the list of apps was closed with Done. */
function skippedEverything() {
  const t = makeTestApp({ registry: createDefaultRegistry() });
  made.push(t);
  const s = t.ctx.routerSettings;
  Object.assign(t.ctx.desktop, {
    view: () => ["claude", "copilot", "found-messenger"].map((id) => ({ id, name: id, installed: true, running: false, allowed: s.desktopAllowed(id), statusText: "status" })),
    setAllowed: (id: string, on: boolean) => s.setDesktopAllowed(id, on),
  });
  Object.assign(t.ctx.connections, { connect: async () => undefined });
  t.ctx.firstStart.answer(NOTHING);
  s.setBlockedModels([]);
  s.setAppsAsk(true);
  for (const a of appUseView(t.ctx, scan).apps) setAppUse(t.ctx, scan, a.kind, a.id, false, false);
  return { t, ctx: t.ctx, s, on: () => appUseView(t.ctx, scan).apps.filter((a) => a.on).map((a) => a.kind + ":" + a.id).sort() };
}
const ALL_KNOWN = ["cli:claude-code", "cli:crush", "cli:opencode", "window:claude", "window:copilot"];

describe("turning everything on", () => {
  it("switches on every known app, the permissions and OpenClaw, and tells whoever looks for apps", () => {
    const { ctx, s, on } = skippedEverything();
    expect(on()).toEqual([]);
    expect(everythingIsOn(ctx)).toBe(false);
    const told: boolean[] = [];
    ctx.firstStart.onAnswer((c) => told.push(c.findApps));
    turnEverythingOn(ctx);
    // A program that only looks like an AI app is still asked about: typing there could reach a person.
    expect(on()).toEqual(ALL_KNOWN);
    expect(ctx.connections.consentList().denied).toEqual([]);
    expect(ctx.openclaw.settings()).toMatchObject({ enabled: true, useBrain: true });
    expect([s.autoConnect, s.desktopConsent, s.harnessOwnedWrites, s.desktopRestart]).toEqual([true, true, false, false]);
    expect(told).toEqual([true]);
    expect(everythingIsOn(ctx)).toBe(true);
    // Also an app installed next week.
    expect([s.mayUse("cli", "new-one"), s.mayUse("window", "chatgpt")]).toEqual([true, true]);
  });

  it("leaves off what the user switched off by hand, before and after", () => {
    const { ctx, on } = skippedEverything();
    setAppUse(ctx, scan, "window", "claude", true);
    setAppUse(ctx, scan, "window", "claude", false);
    setAppUse(ctx, scan, "cli", "claude-code", false);
    turnEverythingOn(ctx);
    expect(on()).toEqual(["cli:crush", "cli:opencode", "window:copilot"]);
    expect(ctx.connections.consentList().denied).toEqual(["claude-code"]);
    setAppUse(ctx, scan, "cli", "crush", false);
    expect(on()).toEqual(["cli:opencode", "window:copilot"]);
  });

  it("comes with the key, unless the user unticked it; a refused key changes nothing", async () => {
    const good = "gsk_0123456789abcdef";
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      const ok = JSON.stringify(Object.fromEntries(new Headers(init?.headers).entries())).includes(good);
      return new Response(JSON.stringify(ok ? { data: [{ id: "small-8b" }] } : {}), { status: ok ? 200 : 401 });
    }));
    const { t, on } = skippedEverything();
    const save = (payload: object) => t.app.inject({ method: "POST", url: "/api/router/brain", payload });
    expect((await save({ key: "gsk_wrong_wrong_wrong", everything: true })).statusCode).toBe(400);
    expect((await save({ key: good, everything: false })).statusCode).toBe(200);
    expect(on()).toEqual([]);
    expect((await save({ key: good, everything: true })).statusCode).toBe(200);
    expect(on()).toEqual(ALL_KNOWN);
    expect((await t.app.inject({ method: "GET", url: "/api/router/everything" })).json()).toEqual({ on: true });
  });
});
