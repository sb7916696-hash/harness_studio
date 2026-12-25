/**
 * The owner's remaining features: lazy start-up, warm sessions, the app-history folder, the automatic-connections switch and
 * the harness browser tool. Unit tests: no real app or agent is started (the machine scan is replaced).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ModelInfo, ProviderAdapter } from "@harness-studio/providers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserController, createBrowserTool } from "../src/browser/controller.js";
import { automaticConnections, SwitchedConsent } from "../src/context.js";
import { appHistoryDir, appHistoryRoot, folderForApp } from "../src/routes/app-history.js";
import { discoverModels, invalidateProviderState } from "../src/routes/providers.js";
import { prepareAgents } from "../src/routes/router.js";
import { nearLimit, planWarm, WarmKeeper, type WarmDeps } from "../src/routes/warm-agents.js";
import { QuotaLedger } from "../src/router/quota-policy.js";
import { RouterSettings } from "../src/router/settings.js";
import { freshDir, makeTestApp } from "./helpers.js";

/** The machine scan never finishes unless a test says so: it stands for the slow background reading at start-up. */
const scanGate = vi.hoisted(() => ({ release: () => undefined as void, calls: 0 }));
vi.mock("../src/desktop-scan.js", async (original) => ({
  ...(await original<typeof import("../src/desktop-scan.js")>()),
  scanDesktopApps: () => {
    scanGate.calls += 1;
    return new Promise<[]>((resolve) => {
      scanGate.release = () => resolve([]);
    });
  },
}));

const later = (ms: number) => new Promise<"later">((resolve) => setTimeout(() => resolve("later"), ms));

describe("the app-history folder", () => {
  it("is ~/.harness/session-folder, made with one folder per app", () => {
    const home = freshDir("vel-history-");
    const root = path.join(home, ".harness", "session-folder");
    expect(appHistoryRoot(home, {})).toBe(root);
    expect(fs.existsSync(root)).toBe(false);
    expect(appHistoryDir({ userHome: home, env: {} })).toBe(root);
    expect(fs.statSync(root).isDirectory()).toBe(true);
    expect(appHistoryDir({ userHome: home, env: {}, appId: "codex" })).toBe(path.join(root, "codex"));
    // An app id is one folder name: it cannot climb out.
    for (const appId of ["../../x", "..", "a/b\\c", ""]) {
      const dir = appHistoryDir({ userHome: home, env: {}, appId });
      expect(path.dirname(dir)).toBe(root);
    }
    expect(appHistoryRoot(home, { HARNESS_APP_HISTORY_DIR: path.join(home, "elsewhere") })).toBe(path.join(home, "elsewhere"));
  });

  it("never replaces the folder of a real task", () => {
    const home = freshDir("vel-history-");
    expect(folderForApp("C:/work/project", { userHome: home, env: {} })).toBe("C:/work/project");
    expect(fs.existsSync(path.join(home, "Harness-Studio"))).toBe(false);
    expect(folderForApp(null, { userHome: home, env: {}, appId: "x" })).toBe(path.join(home, ".harness", "session-folder", "x"));
    expect(folderForApp("  ", { userHome: home, env: {} })).toBe(appHistoryRoot(home, {}));
  });
});

describe("the switch for automatic connections", () => {
  it("is on by default, is saved, and HARNESS_AUTO_CONNECT=0 forces it off", () => {
    const t = makeTestApp();
    expect(t.ctx.routerSettings.autoConnect).toBe(true);
    expect(automaticConnections(t.ctx.routerSettings, {})).toBe(true);
    expect(automaticConnections(t.ctx.routerSettings, { HARNESS_AUTO_CONNECT: "0" })).toBe(false);
    t.ctx.routerSettings.setAutoConnect(false);
    expect(new RouterSettings(t.ctx.settings).autoConnect).toBe(false);
    expect(automaticConnections(t.ctx.routerSettings, {})).toBe(false);
    // Saving another router setting keeps it.
    t.ctx.routerSettings.setThinking("high");
    expect(new RouterSettings(t.ctx.settings).autoConnect).toBe(false);
  });

  it("changes the probe permission at once; the user's own choice per agent still wins", () => {
    let on = true;
    const consent = new SwitchedConsent(null, () => on);
    expect(consent.verdict("a")).toEqual({ allowed: true, basis: "automatic" });
    consent.allow("b");
    consent.deny("c");
    on = false;
    expect(consent.verdict("a")).toEqual({ allowed: false, basis: "not-allowed" });
    expect(consent.mayPrompt("b")).toBe(true);
    expect(consent.verdict("a", { freeLocal: true })).toEqual({ allowed: true, basis: "free-local" });
    on = true;
    expect(consent.verdict("c")).toEqual({ allowed: false, basis: "denied" });
  });

  it("is read and written over the API", async () => {
    const t = makeTestApp();
    const get = async () => (await t.app.inject({ method: "GET", url: "/api/router/auto-connect" })).json() as Record<string, boolean>;
    const saved = process.env.HARNESS_AUTO_CONNECT;
    delete process.env.HARNESS_AUTO_CONNECT;
    try {
      expect(await get()).toEqual({ autoConnect: true, effective: true, envOff: false });
      const put = await t.app.inject({ method: "PUT", url: "/api/router/auto-connect", payload: { autoConnect: false } });
      expect(put.statusCode).toBe(200);
      expect(await get()).toEqual({ autoConnect: false, effective: false, envOff: false });
      expect((await t.app.inject({ method: "PUT", url: "/api/router/auto-connect", payload: { autoConnect: "yes" } })).statusCode).toBe(400);
      expect((await t.app.inject({ method: "PUT", url: "/api/router/auto-connect", payload: {} })).statusCode).toBe(400);
      await t.app.inject({ method: "PUT", url: "/api/router/auto-connect", payload: { autoConnect: true } });
      process.env.HARNESS_AUTO_CONNECT = "0";
      expect(await get()).toEqual({ autoConnect: true, effective: false, envOff: true });
    } finally {
      if (saved === undefined) delete process.env.HARNESS_AUTO_CONNECT;
      else process.env.HARNESS_AUTO_CONNECT = saved;
      await t.app.close();
    }
  });
});

describe("lazy start-up", () => {
  it("lets the first prompt go while the agents are still being read, when something can already answer", async () => {
    const t = makeTestApp();
    const saved = { providerId: "mock", modelId: "mock-scripted", label: "Scripted", free: true, local: false, tools: true, contextWindow: 100_000 };
    t.ctx.modelRouter.setSource({ direct: async () => [saved], allowPaid: () => false, limits: () => t.ctx.routerSettings.limits, tokensToday: () => 0 });
    vi.spyOn(t.ctx.modelPool, "refresh").mockResolvedValue();
    const prepared = prepareAgents(t.ctx, () => undefined);
    expect(await Promise.race([prepared.usable.then(() => "usable"), later(5_000)])).toBe("usable");
    expect(await Promise.race([prepared.done.then(() => "done"), later(50)])).toBe("later");
    scanGate.release();
    await prepared.done;
    await t.app.close();
  });

  it("waits for the reading when nothing is known yet (a first start)", async () => {
    const t = makeTestApp();
    t.ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false, limits: () => t.ctx.routerSettings.limits, tokensToday: () => 0 });
    // The pool's own listing runs installed programs: not in a test.
    const refresh = vi.spyOn(t.ctx.modelPool, "refresh").mockResolvedValue();
    const steps: string[] = [];
    const prepared = prepareAgents(t.ctx, (s) => steps.push(s));
    expect(await Promise.race([prepared.usable.then(() => "usable"), later(200)])).toBe("later");
    scanGate.release();
    await prepared.usable;
    await prepared.done;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(["finding the CLI agents", "listing each agent's models"]);
    await t.app.close();
  });

  it("reads a provider list once, answers the router with what it has, and refreshes behind it", async () => {
    const model = (id: string): ModelInfo => ({ provider: "openai-compat", id, contextWindow: 1000, maxOutputTokens: 10, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" });
    let calls = 0;
    const gates: Array<(models: ModelInfo[]) => void> = [];
    const adapter = { listModels: () => { calls += 1; return new Promise<ModelInfo[]>((resolve) => gates.push(resolve)); } } as unknown as ProviderAdapter;
    const fallback = [model("fallback")];
    const auth = {} as never;
    // Never read yet: the router waits only its own short time; both callers share one request.
    const quick = discoverModels("native:lazy-test", adapter, auth, fallback, { waitMs: 20 });
    const full = discoverModels("native:lazy-test", adapter, auth, fallback);
    expect((await quick).map((m) => m.id)).toEqual(["fallback"]);
    expect(calls).toBe(1);
    gates[0]!([model("first")]);
    expect((await full).map((m) => m.id)).toEqual(["first"]);
    // Older than the cache time: the router gets the older list at once, and it is read again behind it.
    const real = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 6 * 60_000);
    try {
      expect((await discoverModels("native:lazy-test", adapter, auth, fallback, { waitMs: 20_000 })).map((m) => m.id)).toEqual(["first"]);
      expect(calls).toBe(2);
      // A key changed meanwhile: the answer to the old question is not kept.
      invalidateProviderState("provider:lazy-test");
      gates[1]!([model("old-key")]);
      const next = discoverModels("native:lazy-test", adapter, auth, fallback);
      expect(calls).toBe(3);
      gates[2]!([model("new-key")]);
      expect((await next).map((m) => m.id)).toEqual(["new-key"]);
    } finally {
      spy.mockRestore();
      invalidateProviderState("provider:lazy-test");
    }
    // A list that fails gives the fallback and is not cached.
    const broken = { listModels: () => { throw new Error("down"); } } as unknown as ProviderAdapter;
    expect((await discoverModels("native:lazy-broken", broken, auth, fallback)).map((m) => m.id)).toEqual(["fallback"]);
  });
});

describe("which live sessions are kept ready", () => {
  const order = async () => ["top", "second", "third"];
  const none = () => null;

  it("keeps only the last used agent, else the router's first choice", async () => {
    expect((await planWarm({ live: ["top", "second", "third"], lastUsed: "third", ranked: order, near: none })).agents).toEqual(["third"]);
    expect((await planWarm({ live: ["top", "second"], lastUsed: null, ranked: order, near: none })).agents).toEqual(["top"]);
    // The last used one has no live session (a direct model, a one-shot CLI, or resting): the router's first with one.
    expect((await planWarm({ live: ["second", "third"], lastUsed: "openrouter", ranked: order, near: none })).agents).toEqual(["second"]);
    expect((await planWarm({ live: [], lastUsed: "top", ranked: order, near: none })).agents).toEqual([]);
    expect((await planWarm({ live: ["other"], lastUsed: null, ranked: order, near: none })).agents).toEqual([]);
  });

  it("does not rank at all when the last used agent is fine", async () => {
    const ranked = vi.fn(order);
    await planWarm({ live: ["top"], lastUsed: "top", ranked, near: none });
    expect(ranked).not.toHaveBeenCalled();
  });

  it("warms the next one in advance when the current one is near a limit", async () => {
    const near = (id: string) => (id === "top" ? "almost out" : null);
    const plan = await planWarm({ live: ["top", "second", "third"], lastUsed: "top", ranked: order, near });
    expect(plan.agents).toEqual(["top", "second"]);
    expect(plan.why.join(" ")).toContain("almost out");
    // The next one is near its limit too: the one after it.
    expect((await planWarm({ live: ["top", "second", "third"], lastUsed: "top", ranked: order, near: (id) => (id === "third" ? null : "low") })).agents).toEqual(["top", "third"]);
    // Nobody else is free.
    expect((await planWarm({ live: ["top"], lastUsed: "top", ranked: order, near })).agents).toEqual(["top"]);
  });

  it("reads 'near a limit' only from known figures", () => {
    const now = 1_000_000_000;
    const who = { agentId: "a", modelKey: "a/default" };
    const noWindow = { minutesLeft: () => null, windowStarted: () => false };
    const quota = new QuotaLedger();
    expect(nearLimit(who, { quota, ...noWindow }, now)).toBeNull();
    quota.setLimit({ scope: "application", subject: "a", maxRequests: 100, windowMinutes: 300, evidence: "app-reported" });
    quota.record("application", "a", now, { requests: 10 });
    expect(nearLimit(who, { quota, ...noWindow }, now)).toBeNull();
    quota.record("application", "a", now, { requests: 80 });
    expect(nearLimit(who, { quota, ...noWindow }, now)).toContain("10 requests left");
    const used = new QuotaLedger();
    used.markExhausted("model", "a/default", now, now + 60_000);
    expect(nearLimit(who, { quota: used, ...noWindow }, now)).toContain("used up");
    expect(nearLimit(who, { quota: used, ...noWindow }, now + 120_000)).toBeNull();
    // The daily window counts only once it has started.
    expect(nearLimit(who, { quota: new QuotaLedger(), minutesLeft: () => 5, windowStarted: () => false }, now)).toBeNull();
    expect(nearLimit(who, { quota: new QuotaLedger(), minutesLeft: () => 5, windowStarted: () => true }, now)).toContain("5 min");
    expect(nearLimit(who, { quota: new QuotaLedger(), minutesLeft: () => 50, windowStarted: () => true }, now)).toBeNull();
  });

  it("asks for sessions only when the plan changes, and remembers the last used agent across restarts", async () => {
    const file = path.join(freshDir("vel-warm-"), "last.json");
    const state = { lastKey: null as string | null, near: false, live: ["top", "second"] };
    const keep = vi.fn();
    const deps: WarmDeps = {
      live: () => state.live,
      lastKey: () => state.lastKey,
      isAgent: (id) => id === "top" || id === "second",
      ranked: async () => ["top", "second"],
      near: (id) => (state.near && id === "second" ? "low" : null),
      cwd: () => "C:/work",
      keep,
      file,
    };
    const keeper = new WarmKeeper(deps);
    await keeper.update();
    await keeper.update();
    expect(keep.mock.calls).toEqual([[["top"], "C:/work"]]);
    state.lastKey = "second/default";
    await keeper.update();
    expect(keep.mock.calls.at(-1)).toEqual([["second"], "C:/work"]);
    // A direct provider answering does not replace the remembered agent.
    state.lastKey = "openrouter/some-model";
    await keeper.update();
    expect(keep).toHaveBeenCalledTimes(2);
    state.near = true;
    await keeper.update();
    expect(keep.mock.calls.at(-1)).toEqual([["second", "top"], "C:/work"]);
    state.live = [];
    await keeper.update();
    expect(keep.mock.calls.at(-1)).toEqual([[], "C:/work"]);
    keeper.stop();
    state.live = ["top", "second"];
    expect(await keeper.update()).toBeNull();
    const restarted = new WarmKeeper({ ...deps, lastKey: () => null, near: () => null });
    expect((await restarted.update())?.agents).toEqual(["second"]);
    restarted.stop();
  });
});

describe("the harness browser tool", () => {
  let server: http.Server;
  let base = "";
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Page " + (req.url ?? "").slice(1) + "</title><h1>Hello</h1>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("names every action in the part a text-mode CLI agent sees", () => {
    const tool = createBrowserTool(new BrowserController());
    const seen = tool.description.split("\n")[0]!;
    expect(seen.length).toBeLessThanOrEqual(160);
    for (const action of ["navigate", "read_page", "find", "click", "fill", "type", "press", "read_text", "screenshot", "back", "forward", "reload", "tabs"]) expect(seen).toContain(action);
    expect(tool.description).toContain("never the user's own browser");
  });

  it("opens, switches and closes tabs on a real page", async () => {
    const browser = new BrowserController();
    const tool = createBrowserTool(browser);
    const call = async (input: Record<string, unknown>) => (await tool.execute(input, {} as never)) as { text: string; isError?: boolean };
    try {
      expect((await call({ action: "tabs" })).text).toBe("No tab is open.");
      expect((await call({ action: "navigate", url: base + "one" })).text).toContain("Page one");
      expect((await call({ action: "new_tab", url: base + "two" })).text).toContain("Page two");
      const listed = (await call({ action: "tabs" })).text;
      expect(listed).toContain("<untrusted_page_content>");
      expect(listed).toMatch(/tab-2 \(active\) .*two/);
      expect((await call({ action: "switch_tab", tab: "tab-1" })).text).toContain("Page one");
      expect((await call({ action: "close_tab", tab: "tab-1" })).text).toContain("Page two");
      expect((await call({ action: "switch_tab", tab: "tab-9" })).isError).toBe(true);
      expect((await call({ action: "close_tab" })).text).toContain("needs a tab id");
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("says a web search answered, or that only bot checks were left", async () => {
    const browser = new BrowserController();
    const tool = createBrowserTool(browser);
    const open = vi.spyOn(browser, "open").mockResolvedValueOnce({ kind: "search", url: "https://example.test/", query: "cats", fellBack: false, engine: "bing", engineLabel: "Bing", challenge: false })
      .mockResolvedValueOnce({ kind: "search", url: "https://example.test/", query: "cats", fellBack: false, challenge: true });
    const call = async () => ((await tool.execute({ action: "navigate", url: "cats" }, {} as never)) as { text: string }).text;
    // The built-in browser never names the engine it used.
    expect(await call()).toContain("Searched the web for cats.");
    expect(await call()).toContain("bot check");
    expect(open).toHaveBeenCalledTimes(2);
  });
});
