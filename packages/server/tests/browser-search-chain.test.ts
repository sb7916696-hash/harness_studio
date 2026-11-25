/**
 * Omnibox search chain, tabs and loading state with a scripted fake page (unit; no Chromium, no network).
 * Real-engine behaviour is recorded in docs/engineering/live/browser-search-and-fetch.md.
 */
import { describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";
import { chainOrder, engineSearchUrl, engineById, normalizeSearchConfig } from "../src/browser/search-engines.js";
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

describe("search engine chain", () => {
  it("encodes the query and knows the default order", () => {
    expect(engineSearchUrl(engineById("bing")!, "a&b=c #1")).toBe("https://www.bing.com/search?q=a%26b%3Dc+%231");
    expect(chainOrder({ preferred: null, disabled: [] })[0]?.id).toBe("duckduckgo");
    expect(chainOrder({ preferred: "brave", disabled: ["duckduckgo"] }).map((e) => e.id).slice(0, 2)).toEqual(["brave", "bing"]);
    expect(normalizeSearchConfig({ preferred: "nope", disabled: ["bing", 3] })).toEqual({ preferred: null, disabled: ["bing"] });
  });

  it("skips an engine that shows a 418 page, uses the next one, and does not ask the blocked engine again during the cooldown", async () => {
    const fake = fakePage((url) => (url.startsWith("https://duckduckgo.com/") ? { finalUrl: DDG_418 } : {}));
    const controller = controllerWith(fake.page);
    const first = await controller.open("open source browser");
    expect(first).toMatchObject({ kind: "search", engine: "bing", engineLabel: "Bing", challenge: false });
    expect(first.skipped?.[0]?.engine).toBe("DuckDuckGo");
    expect(first.skipped?.[0]?.reason).toMatch(/bot check/);
    expect(fake.visited).toEqual(["https://duckduckgo.com/?q=open+source+browser", "https://www.bing.com/search?q=open+source+browser"]);
    const second = await controller.open("another query");
    expect(second.engine).toBe("bing");
    expect(fake.visited.filter((u) => u.startsWith("https://duckduckgo.com/"))).toHaveLength(1); // not retried
    expect(second.skipped?.[0]?.reason).toMatch(/paused/);
    expect(controller.searchState().health.duckduckgo?.state).toBe("blocked");
    controller.resetSearchHealth();
    await controller.open("third");
    expect(fake.visited.filter((u) => u.startsWith("https://duckduckgo.com/"))).toHaveLength(2);
  });

  it("detects a captcha page that answers 200, and a 429", async () => {
    const fake = fakePage((url) =>
      url.includes("duckduckgo") ? { text: "Please verify you are human", count: 0 } : url.includes("bing") ? { status: 429 } : {},
    );
    const result = await controllerWith(fake.page).open("x y");
    expect(result.engine).toBe("brave");
    expect(result.skipped?.map((s) => s.engine)).toEqual(["DuckDuckGo", "Bing"]);
  });

  it("honours the preferred engine and the disabled list", async () => {
    const fake = fakePage(() => ({}));
    const controller = controllerWith(fake.page);
    controller.setSearchConfig({ preferred: "wikipedia", disabled: [] });
    expect((await controller.open("alan turing")).engine).toBe("wikipedia");
    expect(fake.visited[0]).toBe("https://en.wikipedia.org/w/index.php?search=alan+turing&fulltext=1");
  });

  it("reports a challenge, never bypasses it, when every engine is blocked, then pauses without hammering", async () => {
    const fake = fakePage(() => ({ status: 429 }));
    const controller = controllerWith(fake.page);
    const result = await controller.open("anything here");
    expect(result.challenge).toBe(true);
    expect(fake.visited.length).toBe(7);
    const again = await controller.open("anything again");
    expect(again.challenge).toBe(true);
    expect(fake.visited.length).toBe(7); // all paused: no new requests
  });

  it("falls to the next engine on a network failure and throws when none is reachable", async () => {
    const some = fakePage((url) => (url.includes("duckduckgo") ? { throws: "net::ERR_CONNECTION_TIMED_OUT" } : {}));
    expect((await controllerWith(some.page).open("q q")).engine).toBe("bing");
    const none = fakePage(() => ({ throws: "net::ERR_INTERNET_DISCONNECTED" }));
    await expect(controllerWith(none.page).open("q q")).rejects.toThrow(/DISCONNECTED/);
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
});

describe("search preference route", () => {
  it("persists the preferred engine in the user settings and applies it", async () => {
    const test = makeTestApp();
    try {
      const put = await test.app.inject({ method: "PUT", url: "/api/browser/search", payload: { preferred: "bing", disabled: ["google"] } });
      expect(put.statusCode).toBe(200);
      expect(put.json().order[0]).toBe("bing");
      const get = await test.app.inject({ method: "GET", url: "/api/browser/search" });
      expect(get.json().config).toEqual({ preferred: "bing", disabled: ["google"] });
      expect(test.ctx.settings.read("user").browserSearch).toEqual({ preferred: "bing", disabled: ["google"] });
      const bad = await test.app.inject({ method: "PUT", url: "/api/browser/search", payload: { preferred: "nope" } });
      expect(bad.statusCode).toBe(400);
      const cleared = await test.app.inject({ method: "PUT", url: "/api/browser/search", payload: { preferred: null } });
      expect(cleared.json().config.preferred).toBeNull();
    } finally {
      await test.app.close();
    }
  });
});
