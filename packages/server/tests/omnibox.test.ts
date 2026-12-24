import { describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";
import { resolveOmnibox, searchUrl } from "../src/browser/omnibox.js";
import { makeTestApp } from "./helpers.js";

describe("the address bar", () => {
  it("opens a full address as typed", () => {
    expect(resolveOmnibox("https://example.com/a?b=1")).toEqual({ kind: "url", url: "https://example.com/a?b=1" });
    expect(resolveOmnibox("http://localhost:5173/x")).toEqual({ kind: "url", url: "http://localhost:5173/x" });
  });

  it("treats a domain as a website: https for the internet, http for local hosts", () => {
    expect(resolveOmnibox("example.com")).toEqual({ kind: "domain", url: "https://example.com/" });
    expect(resolveOmnibox("docs.python.org/3/library")).toEqual({ kind: "domain", url: "https://docs.python.org/3/library" });
    expect(resolveOmnibox("localhost:3000")).toEqual({ kind: "domain", url: "http://localhost:3000/" });
    expect(resolveOmnibox("127.0.0.1:8080/health")).toEqual({ kind: "domain", url: "http://127.0.0.1:8080/health" });
  });

  it("searches DuckDuckGo for names and phrases, with the query encoded", () => {
    expect(resolveOmnibox("github")).toEqual({ kind: "search", url: "https://duckduckgo.com/?q=github", query: "github" });
    const phrase = resolveOmnibox("Google AI research");
    expect(phrase.kind).toBe("search");
    expect(new URL(phrase.url).searchParams.get("q")).toBe("Google AI research");
    const tricky = resolveOmnibox("a&b=c #1 /x?");
    expect(new URL(tricky.url).searchParams.get("q")).toBe("a&b=c #1 /x?");
    expect(new URL(tricky.url).searchParams.size).toBe(1);
    expect(tricky.url.startsWith("https://duckduckgo.com/?q=")).toBe(true);
  });

  it("searches for file-like names and anything with spaces, even when it contains a dot", () => {
    expect(resolveOmnibox("main.py").kind).toBe("search");
    expect(resolveOmnibox("package.json").kind).toBe("search");
    expect(resolveOmnibox("best python docs v3.12").kind).toBe("search");
    expect(resolveOmnibox("what is example.com").kind).toBe("search");
  });

  it("still refuses non-web schemes and metadata hosts, and never searches for them", () => {
    expect(() => resolveOmnibox("file:///C:/secrets.txt")).toThrow(/http and https/);
    expect(() => resolveOmnibox("javascript:alert(1)")).toThrow(/http and https/);
    expect(() => resolveOmnibox("data:text/html,<script>1</script>")).toThrow(/http and https/);
    expect(() => resolveOmnibox("http://169.254.169.254/latest/meta-data")).toThrow(/blocked/);
    expect(() => resolveOmnibox("169.254.169.254")).toThrow(/blocked/);
    expect(() => resolveOmnibox("   ")).toThrow(/Type a web address/);
  });

  it("builds a search address that stays on duckduckgo.com", () => {
    expect(new URL(searchUrl("x")).hostname).toBe("duckduckgo.com");
  });
});

describe("the browser's address entry", () => {
  function fakeController(goto: (url: string) => Promise<void>) {
    const visited: string[] = [];
    const controller = new BrowserController();
    // Pin the engine so the address-decision test does not depend on the live engine order.
    controller.setSearchConfig({ preferred: "duckduckgo", disabled: [] });
    (controller as unknown as { page: unknown }).page = {
      goto: async (url: string) => {
        visited.push(url);
        await goto(url);
      },
      url: () => visited[visited.length - 1] ?? "",
      title: async () => "",
      on: () => undefined,
    };
    return { controller, visited };
  }

  it("falls back to a search when a domain does not resolve", async () => {
    const { controller, visited } = fakeController(async (url) => {
      if (!url.includes("duckduckgo.com")) throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at " + url);
    });
    const result = await controller.open("nosuchsite.example");
    expect(result).toMatchObject({ kind: "search", fellBack: true, query: "nosuchsite.example" });
    expect(visited).toEqual(["https://nosuchsite.example/", "https://html.duckduckgo.com/html/?q=nosuchsite.example"]);
  });

  it("does not search after other failures, and does not search after a typed address fails", async () => {
    const timeout = fakeController(async () => {
      throw new Error("Timeout 30000ms exceeded");
    });
    await expect(timeout.controller.open("example.com")).rejects.toThrow(/Timeout/);
    expect(timeout.visited).toEqual(["https://example.com/"]);
    const typed = fakeController(async () => {
      throw new Error("net::ERR_NAME_NOT_RESOLVED");
    });
    await expect(typed.controller.open("https://nosuchsite.example/")).rejects.toThrow(/NAME_NOT_RESOLVED/);
    expect(typed.visited).toHaveLength(1);
  });

  it("opens a search phrase directly", async () => {
    const { controller, visited } = fakeController(async () => undefined);
    expect(await controller.open("best python documentation")).toMatchObject({ kind: "search", fellBack: false });
    expect(visited).toEqual(["https://html.duckduckgo.com/html/?q=best+python+documentation"]);
  });
});

describe("the four kinds of input a user types", () => {
  it("full URL navigates, domain tries https, a site name or phrase searches DuckDuckGo", () => {
    expect(resolveOmnibox("https://github.com/anthropics")).toEqual({ kind: "url", url: "https://github.com/anthropics" });
    expect(resolveOmnibox("github.com")).toEqual({ kind: "domain", url: "https://github.com/" });
    expect(resolveOmnibox("GitHub.com/anthropics/claude-code")).toMatchObject({ kind: "domain", url: "https://github.com/anthropics/claude-code" });
    expect(resolveOmnibox("GitHub")).toEqual({ kind: "search", url: "https://duckduckgo.com/?q=GitHub", query: "GitHub" });
    const phrase = resolveOmnibox("best Java documentation");
    expect(phrase).toEqual({ kind: "search", url: "https://duckduckgo.com/?q=best+Java+documentation", query: "best Java documentation" });
  });

  it("encodes awkward queries without letting them change the address", () => {
    for (const query of ["c++ tutorial", "café menu 日本語", "what is 100% of 5?", "a=b&q=evil", "x#frag y", "https://not a url", "100%", "<script>alert(1)</script> docs"]) {
      const result = resolveOmnibox(query);
      expect(result.kind, query).toBe("search");
      const url = new URL(result.url);
      expect(url.origin).toBe("https://duckduckgo.com");
      expect(url.pathname).toBe("/");
      expect(url.hash).toBe("");
      expect([...url.searchParams.keys()]).toEqual(["q"]);
      expect(url.searchParams.get("q")).toBe(query);
    }
  });

  it("never turns a lookalike into a navigation to another host", () => {
    expect(resolveOmnibox("github.com.evil.example").url).toBe("https://github.com.evil.example/");
    // The userinfo trick is never navigated: it becomes a plain search.
    expect(resolveOmnibox("evil.example@github.com").kind).toBe("search");
    expect(() => resolveOmnibox("ftp://example.com/file")).toThrow(/http and https/);
    expect(() => resolveOmnibox("chrome://settings")).toThrow(/http and https/);
    expect(() => resolveOmnibox("view-source:https://example.com")).toThrow(/http and https/);
  });
});

describe("the address entry reports what it did", () => {
  it("tells the panel when a search replaced a domain that does not exist", async () => {
    const test = makeTestApp();
    try {
      const visited: string[] = [];
      (test.ctx as unknown as { browser: unknown }).browser = {
        open: async (raw: string) => {
          visited.push(raw);
          return raw === "nosuchsite.example"
            ? { kind: "search", url: "https://duckduckgo.com/?q=nosuchsite.example", query: raw, fellBack: true }
            : resolveOmnibox(raw) && { ...resolveOmnibox(raw), fellBack: false };
        },
        status: async () => ({ open: true, url: "https://duckduckgo.com/?q=x", title: "x", width: 1280, height: 800 }),
      };
      const post = async (url: string) => (await test.app.inject({ method: "POST", url: "/api/browser/navigate", payload: { url } })).json() as { navigation?: { kind: string; fellBack: boolean; notice?: string; query?: string } };
      expect((await post("nosuchsite.example")).navigation).toMatchObject({ kind: "search", fellBack: true, query: "nosuchsite.example" });
      expect((await post("nosuchsite.example")).navigation?.notice).toMatch(/web search/);
      expect((await post("GitHub")).navigation).toMatchObject({ kind: "search", fellBack: false, query: "GitHub" });
      expect((await post("github.com")).navigation).toMatchObject({ kind: "domain", fellBack: false });
      expect((await post("github.com")).navigation?.notice).toBeUndefined();
      expect((await post("https://example.com")).navigation).toMatchObject({ kind: "url" });
    } finally {
      await test.app.close();
    }
  });
});
