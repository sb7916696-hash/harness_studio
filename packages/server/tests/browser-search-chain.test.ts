/**
 * Omnibox search, tabs and loading state with a scripted fake page (unit; no Chromium, no network).
 * Search walks an engine chain: a bot check or an unreachable engine is reported and skipped for a
 * cooldown, then the next engine is tried. No engine's name is shown to the model.
 * Real-engine behaviour is recorded in docs/engineering/live/browser-search-and-fetch.md.
 */
import { describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";
import { chainOrder, engineSearchUrl, normalizeSearchConfig, DEFAULT_ENGINE_ID } from "../src/browser/search-engines.js";
import { makeTestApp } from "./helpers.js";

type Answer = { status?: number; finalUrl?: string; text?: string; count?: number; throws?: string };

function fakePage(answer: (url: string) => Answer) {
  const visited: string[] = [];
  let current = "";
  let last: Answer = {};
  let readyState = "complete";
  const page = {
    goto: async (url: string) => {
      visited.push(url);
      last = answer(url);
      if (last.throws !== undefined) throw new Error(last.throws);
      current = last.finalUrl ?? url;
      return { status: () => last.status ?? 200 };
    },
    url: () => current,
    title: async () => "t",
    on: () => undefined,
    waitForSelector: async () => undefined,
    evaluate: async (expr: string) => (expr.includes("readyState") ? readyState : { text: last.text ?? "results", count: last.count ?? 5 }),
    close: async () => undefined,
  };
  return { page, visited, setReady: (v: string) => (readyState = v) };
}

function controllerWith(page: unknown): BrowserController {
  const controller = new BrowserController();
  (controller as unknown as { page: unknown }).page = page;
  return controller;
}

const DDG_418 = "https://duckduckgo.com/static-pages/home-error/418.html?bno=1";

describe("search engine", () => {
  it("encodes the query and orders the fallback chain", () => {
    expect(engineSearchUrl(chainOrder({ preferred: null, disabled: [] })[0]!, "a&b=c #1")).toBe("https://www.bing.com/search?q=a%26b%3Dc+%231&form=QBLH");
    expect(chainOrder({ preferred: null, disabled: [] }).map((e) => e.id)).toEqual(["bing", "brave", "duckduckgo", "mojeek"]);
    // A saved preference moves to the front; disabling drops an engine from the chain.
    expect(chainOrder({ preferred: "brave", disabled: [] }).map((e) => e.id)).toEqual(["brave", "bing", "duckduckgo", "mojeek"]);
    expect(chainOrder({ preferred: null, disabled: ["duckduckgo"] }).map((e) => e.id)).toEqual(["bing", "brave", "mojeek"]);
    expect(normalizeSearchConfig({ preferred: "nope", disabled: ["bing", 3] })).toEqual({ preferred: DEFAULT_ENGINE_ID, disabled: ["bing"] });
  });

  it("reports a 418 bot-check page and never bypasses it", async () => {
    const fake = fakePage(() => ({ finalUrl: DDG_418 }));
    const controller = controllerWith(fake.page);
    // One engine left in the chain, so the blocked page is the one reported.
    controller.setSearchConfig({ preferred: "duckduckgo", disabled: ["bing", "brave", "mojeek"] });
    const first = await controller.open("open source browser");
    expect(first).toMatchObject({ kind: "search", challenge: true });
    expect(fake.visited).toEqual(["https://html.duckduckgo.com/html/?q=open+source+browser"]);
    expect(controller.searchState().health.duckduckgo?.state).toBe("blocked");
    controller.resetSearchHealth();
    expect(controller.searchState().health.duckduckgo).toBeUndefined();
  });

  it("moves to the next engine when one answers with a bot check, and reports which were skipped", async () => {
    const blockedThenOk = fakePage((url) => (url.includes("bing.com") ? { finalUrl: "https://www.bing.com/search?q=x", status: 429 } : {}));
    const controller = controllerWith(blockedThenOk.page);
    const result = await controller.open("x y");
    expect(result).toMatchObject({ kind: "search", challenge: false });
    expect(result.engine).not.toBe("bing");
    expect(result.skipped?.[0]?.engine).toBe("bing");
  });

  it("detects a captcha page that answers 200, and a 429", async () => {
    const captcha = fakePage(() => ({ text: "Please verify you are human", count: 0 }));
    expect((await controllerWith(captcha.page).open("x y")).challenge).toBe(true);
    const throttled = fakePage(() => ({ status: 429 }));
    expect((await controllerWith(throttled.page).open("x y")).challenge).toBe(true);
  });

  it("puts a saved preference first", async () => {
    const fake = fakePage(() => ({}));
    const controller = controllerWith(fake.page);
    controller.setSearchConfig({ preferred: "brave", disabled: [] });
    await controller.open("alan turing");
    expect(fake.visited[0]).toBe("https://search.brave.com/search?q=alan+turing");
  });

  it("throws when the engine's page is unreachable", async () => {
    const none = fakePage(() => ({ throws: "net::ERR_INTERNET_DISCONNECTED" }));
    await expect(controllerWith(none.page).open("q q")).rejects.toThrow(/DISCONNECTED/);
  });

  it("does not leak the engine's name or a list of engines in its state", () => {
    const controller = controllerWith(fakePage(() => ({})).page);
    const state = controller.searchState();
    expect(state.engines).toEqual([]);
    expect(state.order).toEqual([]);
  });
});

describe("loading state and tabs", () => {
  it("reports loading while a navigation is in flight and while the document is not complete", async () => {
    const fake = fakePage(() => ({}));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const origGoto = fake.page.goto;
    fake.page.goto = async (url: string) => {
      await gate;
      return origGoto(url);
    };
    const controller = controllerWith(fake.page);
    const pending = controller.open("https://example.com/");
    expect((await controller.status()).loading).toBe(true);
    release();
    await pending;
    expect((await controller.status()).loading).toBe(false);
    fake.setReady("interactive");
    expect((await controller.status()).loading).toBe(true);
  });

  it("opens, switches and closes tabs", async () => {
    const pages = [fakePage(() => ({})), fakePage(() => ({})), fakePage(() => ({}))];
    let n = 0;
    const controller = new BrowserController();
    const internals = controller as unknown as { page: unknown; browser: unknown; context: unknown };
    internals.browser = { newPage: async () => pages[n++]!.page, close: async () => undefined };
    internals.context = { newPage: async () => pages[n++]!.page };
    const first = pages[n++]!.page;
    (controller as unknown as { adopt(p: unknown, a: boolean): void }).adopt(first, true);
    await controller.open("https://a.example/");
    await controller.newTab("https://b.example/");
    let status = await controller.status();
    expect(status.tabs.map((t) => t.url)).toEqual(["https://a.example/", "https://b.example/"]);
    expect(status.tabs.map((t) => t.active)).toEqual([false, true]);
    await controller.activateTab(status.tabs[0]!.id);
    expect((await controller.status()).url).toBe("https://a.example/");
    await controller.closeTab(status.tabs[0]!.id);
    status = await controller.status();
    expect(status.tabs).toHaveLength(1);
    expect(status.url).toBe("https://b.example/");
    await expect(controller.activateTab("tab-99")).rejects.toThrow(/Unknown tab/);
  });

  it("keeps the page's viewport in step with the panel so the picture fills it", async () => {
    const fake = fakePage(() => ({}));
    const sizes: Array<{ width: number; height: number }> = [];
    (fake.page as unknown as { setViewportSize: (s: { width: number; height: number }) => Promise<void> }).setViewportSize = async (s) => {
      sizes.push(s);
    };
    const controller = controllerWith(fake.page);
    await controller.setViewport(1000, 620);
    expect(sizes).toEqual([{ width: 1000, height: 620 }]);
    // The status reports the same shape the panel asked for.
    expect(await controller.status()).toMatchObject({ width: 1000, height: 620 });
    // Out-of-range sizes are clamped instead of stored.
    await controller.setViewport(10, 10);
    expect(await controller.status()).toMatchObject({ width: 720, height: 400 });
  });
});

describe("search preference route", () => {
  it("accepts only the one engine and never persists a choice", async () => {
    const test = makeTestApp();
    try {
      // Naming the one engine (or nothing to disable) is accepted as a no-op.
      const put = await test.app.inject({ method: "PUT", url: "/api/browser/search", payload: { preferred: DEFAULT_ENGINE_ID, disabled: [] } });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toMatchObject({ engines: [], order: [], config: { preferred: DEFAULT_ENGINE_ID, disabled: [] } });
      const get = await test.app.inject({ method: "GET", url: "/api/browser/search" });
      expect(get.json()).toMatchObject({ engines: [], config: { preferred: DEFAULT_ENGINE_ID } });
      expect(test.ctx.settings.read("user").browserSearch).toBeUndefined();
      // A name that is not the one engine is refused, so nothing pretends there is a choice.
      const bad = await test.app.inject({ method: "PUT", url: "/api/browser/search", payload: { preferred: "nope" } });
      expect(bad.statusCode).toBe(400);
    } finally {
      await test.app.close();
    }
  });
});
