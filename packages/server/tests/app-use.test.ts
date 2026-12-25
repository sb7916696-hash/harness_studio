/** One switch per AI app on this computer (router/app-use.ts): what is off, or not answered yet, is never used, whoever asks. */
import { afterAll, describe, expect, it } from "vitest";
import { appUseView, keepWhatWasUsed, setAppUse, type ScanSource } from "../src/router/app-use.js";
import { SwitchedConsent } from "../src/context.js";
import { blockedModels } from "../src/router/blocked-models.js";
import { RouterSettings } from "../src/router/index.js";
import { FirstStart } from "../src/setup.js";
import { SettingsController } from "../src/settings.js";
import type { FoundCliAgent } from "../src/agents.js";
import { freshDir, makeTestApp, type TestApp } from "./helpers.js";

const made: TestApp[] = [];
afterAll(async () => { for (const a of made) await a.app.close(); });

const cli = (id: string, name: string): FoundCliAgent => ({ id, name, path: "C:\\bin\\" + id + ".exe", acp: false, ready: true });
const FOUND = [cli("claude-code", "Claude Code"), cli("opencode", "OpenCode")];
const scan: ScanSource = { finished: () => true, agents: () => FOUND };

/** The server's own parts, with a stand-in for the windows on this computer and for connecting. */
function setup() {
  const t = makeTestApp();
  made.push(t);
  const windows = ["claude", "chatgpt", "gemini-app"];
  const connected: string[] = [];
  const s = t.ctx.routerSettings;
  Object.assign(t.ctx.desktop, {
    view: () => windows.map((id) => ({ id, name: id, installed: true, running: false, allowed: s.desktopAllowed(id), statusText: "status" })),
    setAllowed: (id: string, on: boolean) => s.setDesktopAllowed(id, on),
  });
  Object.assign(t.ctx.connections, { connect: async (a: { id: string }) => void connected.push(a.id) });
  const row = (kind: string, id: string) => appUseView(t.ctx, scan).apps.find((a) => a.kind === kind && a.id === id)!;
  return { t, ctx: t.ctx, s, connected, row };
}

describe("the apps the harness may use", () => {
  it("are all off on a new installation, and it asks", () => {
    const { ctx, s, row } = setup();
    s.setAppsAsk(true);
    const v = appUseView(ctx, scan);
    expect(v).toMatchObject({ scanned: true, ask: true });
    expect(v.apps.map((a) => a.kind + ":" + a.id).sort()).toEqual(["cli:claude-code", "cli:opencode", "window:chatgpt", "window:claude", "window:gemini-app"]);
    expect(v.apps.every((a) => !a.on && !a.decided)).toBe(true);
    expect(row("window", "claude").note).toMatch(/normal chat only.*Anthropic's consumer terms/s);
    expect(appUseView(ctx, { ...scan, finished: () => false })).toMatchObject({ scanned: false, ask: false });
  });

  it("turns one on without the others, connects it, and turns it off again", () => {
    const { ctx, s, connected, row } = setup();
    s.setAppsAsk(true);
    setAppUse(ctx, scan, "cli", "claude-code", true);
    expect(connected).toEqual(["claude-code"]);
    expect(row("cli", "claude-code")).toMatchObject({ on: true, decided: true });
    expect(row("cli", "opencode").on).toBe(false);
    expect(row("window", "claude").on).toBe(false);
    setAppUse(ctx, scan, "cli", "claude-code", false);
    expect(row("cli", "claude-code")).toMatchObject({ on: false, decided: true });
    expect(ctx.connections.consentList().denied).toContain("claude-code");
  });

  it("does not bring back other windows when the general switch was off", () => {
    const { ctx, s } = setup();
    s.setAppsAsk(true);
    s.setDesktopAllowed("chatgpt", true);
    s.setDesktopConsent(false);
    setAppUse(ctx, scan, "window", "claude", true);
    expect(s.desktopConsent).toBe(true);
    expect([s.desktopAllowed("claude"), s.desktopAllowed("chatgpt")]).toEqual([true, false]);
  });

  it("keeps what an older installation used, and asks only about the rest", () => {
    const { ctx, s, row } = setup();
    const verdicts: Record<string, unknown> = { "claude-code": { allowed: false, basis: "blocked" }, opencode: { allowed: true, basis: "automatic" } };
    Object.assign(ctx.connections, { promptVerdict: (id: string) => verdicts[id] });
    s.setDesktopAllowed("gemini-app", false);
    keepWhatWasUsed(ctx, scan);
    expect(s.appsAsk).toBe(true);
    expect(row("cli", "opencode")).toMatchObject({ on: true, decided: true });
    expect(row("window", "chatgpt")).toMatchObject({ on: true, decided: true });
    expect(row("window", "gemini-app")).toMatchObject({ on: false, decided: true });
    expect(appUseView(ctx, scan).apps.filter((a) => !a.decided).map((a) => a.id).sort()).toEqual(["claude", "claude-code"]);
    // Only once: a later scan does not switch a new app on.
    FOUND.push(cli("new-one", "New one"));
    keepWhatWasUsed(ctx, scan);
    FOUND.pop();
    expect(s.mayUse("cli", "new-one")).toBe(false);
  });

  it("answers over the API, drops unknown apps, and closing the list leaves the rest off", async () => {
    const { t, s } = setup();
    s.setAppsAsk(true);
    const put = async (payload: unknown) => (await t.app.inject({ method: "PUT", url: "/api/router/apps", payload: payload as object })).json<{ apps: Array<{ id: string; on: boolean; decided: boolean }> }>();
    await put({ apps: [{ kind: "window", id: "chatgpt", on: true }, { kind: "window", id: "nothing-like-it", on: true }] });
    expect(s.useChoice("window", "nothing-like-it")).toBeUndefined();
    const end = await put({ done: true });
    expect(end.apps.filter((a) => a.on).map((a) => a.id)).toEqual(["chatgpt"]);
    expect(end.apps.every((a) => a.decided)).toBe(true);
    expect((await t.app.inject({ method: "PUT", url: "/api/router/apps", payload: { apps: [{ kind: "x", id: "a", on: true }] } })).statusCode).toBe(400);
  });
});

describe("what the switch rules", () => {
  const at = (dir: string) => new RouterSettings(new SettingsController({ workspaceRoot: dir, userHome: dir, isProjectTrusted: () => false, log: () => undefined }));

  it("prompts, even while apps are connected automatically", () => {
    const s = at(freshDir());
    const consent = new SwitchedConsent(null, () => true, () => blockedModels({}, s.blockedModels), s);
    expect(consent.verdict("opencode")).toEqual({ allowed: true, basis: "automatic" });
    expect(consent.verdict("claude-code")).toEqual({ allowed: false, basis: "blocked" });
    s.setAppsAsk(true);
    expect(consent.verdict("opencode")).toEqual({ allowed: false, basis: "denied" });
    s.setAgentUse("claude-code", true);
    expect(consent.verdict("claude-code")).toEqual({ allowed: true, basis: "user-allowed" });
    // The user's own never-use list still counts.
    s.setBlockedModels(["claude"]);
    expect(consent.verdict("claude-code")).toEqual({ allowed: false, basis: "blocked" });
  });

  it("is kept over a restart", () => {
    const dir = freshDir();
    const s = at(dir);
    s.setAppsAsk(true);
    s.setAgentUse("claude-code", true);
    s.setDesktopAllowed("claude", true);
    const again = at(dir);
    expect([again.appsAsk, again.mayUse("cli", "claude-code"), again.mayUse("window", "claude"), again.mayUse("cli", "opencode"), again.mayUse("window", "chatgpt")]).toEqual([true, true, true, false, false]);
  });

  it("starts with the first-start page", () => {
    const dir = freshDir();
    const settings = new SettingsController({ workspaceRoot: dir, userHome: dir, isProjectTrusted: () => false, log: () => undefined });
    const s = new RouterSettings(settings);
    new FirstStart(settings, s, { HARNESS_ASK_FIRST: "1" }).answer({ findApps: true, connectApps: true, desktopApps: true, agentsEdit: true, screenControl: false });
    expect(s.appsAsk).toBe(true);
    expect(s.mayUse("window", "chatgpt")).toBe(false);
  });

  it("the router: a connected command line and a ready window are left out while they are off", async () => {
    const t = makeTestApp();
    made.push(t);
    const window = { id: "chatgpt", name: "ChatGPT" };
    t.ctx.modelRouter.setDesktop({ allowed: (id: string) => t.ctx.routerSettings.desktopAllowed(id), isReady: () => true, isOpenable: () => false, readyApps: () => [window], openableApps: () => [], choosableApps: () => [{ ...window, connected: true }], visibleApps: async () => new Set(), view: () => [], setNextTitle: () => undefined } as never);
    const s = t.ctx.routerSettings;
    const keys = async (only?: string) => (await t.ctx.modelRouter.rank("medium", { onlyApp: only })).map((c) => c.key);
    expect(await keys()).toContain("chatgpt/chat");
    s.setAppsAsk(true);
    expect(await keys()).not.toContain("chatgpt/chat");
    // Not even when it is chosen by name.
    expect(await keys("chatgpt")).toEqual([]);
    s.setDesktopAllowed("chatgpt", true);
    expect(await keys()).toContain("chatgpt/chat");
    // A proved way in counts for nothing while the command line is off.
    t.ctx.connections.set({ agentId: "opencode", name: "OpenCode", state: "connected", hasUsableQuota: true, way: { id: "w", args: [], transport: "CLI-HEADLESS" }, tried: [], at: Date.now(), note: "" } as never);
    expect(t.ctx.connections.wayFor("opencode")).toBeNull();
    s.setAgentUse("opencode", true);
    expect(t.ctx.connections.wayFor("opencode")).not.toBeNull();
  });
});
