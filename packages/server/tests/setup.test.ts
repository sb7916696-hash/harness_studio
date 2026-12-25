/** The first start: nothing on the computer is connected or driven before the user has answered, and nobody who already uses it is asked again. */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTestApp, makeWorkspace, type TestApp } from "./helpers.js";
import { setupPending } from "../src/setup.js";

const NONE = { findApps: false, connectApps: false, desktopApps: false, agentsEdit: false, screenControl: false };
const ALL = { findApps: true, connectApps: true, desktopApps: true, agentsEdit: true, screenControl: true };

describe("a page still open from the version before", () => {
  it("saves its answers; what it does not know about stays as it was", async () => {
    const t = makeTestApp();
    const put = async (payload: Record<string, boolean>) => t.app.inject({ method: "PUT", url: "/api/setup", payload });
    const { agentsEdit: _unknown, ...older } = ALL;
    await put({ ...ALL, agentsEdit: false });
    expect((await put(older)).json()).toMatchObject({ choices: { agentsEdit: false } });
    await put(ALL);
    expect((await put(older)).json()).toMatchObject({ choices: { agentsEdit: true } });
    await t.app.close();
  });
});

describe("who is asked", () => {
  const ask = { HARNESS_ASK_FIRST: "1" };
  it("a new user is, one with settings from before is not, and an answer settles it", () => {
    expect(setupPending({}, ask)).toBe(true);
    expect(setupPending({ theme: "x" }, ask)).toBe(true);
    expect(setupPending({ router: { autoConnect: true } }, ask)).toBe(false);
    expect(setupPending({ router: {}, setup: { done: false } }, ask)).toBe(true);
    expect(setupPending({ setup: { done: true } }, ask)).toBe(false);
    expect(setupPending({}, {})).toBe(false);
  });
});

describe("the first-start page", () => {
  let test: TestApp;
  const before = process.env.HARNESS_ASK_FIRST;
  beforeEach(() => {
    process.env.HARNESS_ASK_FIRST = "1";
    test = makeTestApp({ workspace: makeWorkspace() });
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.HARNESS_ASK_FIRST;
    else process.env.HARNESS_ASK_FIRST = before;
    await test.app.close();
  });
  const get = async () => (await test.app.inject({ method: "GET", url: "/api/setup" })).json();
  const put = (payload: unknown) => test.app.inject({ method: "PUT", url: "/api/setup", payload: payload as object });
  const saved = () => JSON.parse(fs.readFileSync(test.ctx.settings.userPath(), "utf-8")) as Record<string, never>;

  it("allows nothing until it is answered, also when a router setting is saved first", async () => {
    expect(await get()).toEqual({ pending: true, choices: NONE });
    expect(test.ctx.routerSettings.autoConnect).toBe(false);
    expect(test.ctx.routerSettings.desktopConsent).toBe(false);
    test.ctx.routerSettings.setBrainProvider("groq");
    expect((await get()).pending).toBe(true);
    expect(saved()).toMatchObject({ router: { autoConnect: false, desktopConsent: false } });
  });

  it("does what was chosen and keeps it", async () => {
    const heard: unknown[] = [];
    test.ctx.firstStart.onAnswer((c) => heard.push(c));
    expect((await put({ ...NONE, findApps: true })).json()).toEqual({ pending: false, choices: { ...NONE, findApps: true } });
    expect(heard).toEqual([{ ...NONE, findApps: true }]);
    expect(test.ctx.routerSettings.desktopAllowed("chatgpt")).toBe(false);
    // A new user's never-use list is empty, not someone else's.
    expect(test.ctx.routerSettings.blockedModels).toEqual([]);
    test.ctx.routerSettings.setBlockedModels(["example"]);
    expect((await put(ALL)).json()).toEqual({ pending: false, choices: ALL });
    expect(test.ctx.routerSettings.blockedModels).toEqual(["example"]);
    expect(saved()).toMatchObject({ desktopControl: true, setup: { done: true, findApps: true } });
    // Without looking for apps there is nothing to connect or to drive.
    expect((await put({ ...ALL, findApps: false })).json().choices).toEqual({ ...NONE, screenControl: true });
    expect((await put({ findApps: true })).statusCode).toBe(400);
  });
});
