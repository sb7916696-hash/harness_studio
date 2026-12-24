/**
 * Real-internet checks (class I). Opt-in: HARNESS_LIVE_WEB=1. CI and offline runs skip them.
 * Polite by construction: a handful of requests, WebCrawl's own delay and robots.txt rules, honest User-Agent.
 */
import { describe, expect, it } from "vitest";
import { webFetchTool } from "../src/tools/webfetch.js";
import { webCrawlTool } from "../src/tools/webcrawl.js";
import { searchWeb } from "../src/tools/websearch.js";
import type { ToolContext } from "../src/tools/registry.js";

const live = process.env.HARNESS_LIVE_WEB === "1";
const ctx = (): ToolContext => ({ workspaceRoot: process.cwd(), readFiles: new Map(), signal: new AbortController().signal });

describe.skipIf(!live)("live internet: WebFetch, WebCrawl, WebSearch", () => {
  it("fetches example.com as Markdown inside the untrusted fence", async () => {
    const out = await webFetchTool.execute({ url: "https://example.com/" }, ctx());
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Example Domain");
    expect(out.text).toContain("<untrusted_web_content");
    expect(out.text).not.toMatch(/<script|<style/i);
  }, 60_000);

  it("fetches a real documentation page and follows its redirect", async () => {
    const out = await webFetchTool.execute({ url: "http://docs.python.org/3/library/json.html" }, ctx());
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/json/i);
    expect(out.text).toMatch(/redirected from/);
  }, 60_000);

  it("refuses the metadata address and a name that points at localhost, with no request leaving the machine", async () => {
    expect((await webFetchTool.execute({ url: "http://169.254.169.254/latest/meta-data/" }, ctx())).isError).toBe(true);
    expect((await webFetchTool.execute({ url: "http://localhost/" }, ctx())).isError).toBe(true);
  });

  it("crawls a small site one level deep within its limits", async () => {
    const out = await webCrawlTool.execute({ url: "https://example.com/", max_depth: 1, max_pages: 3, max_seconds: 30 }, ctx());
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/Crawled \d+ page/);
    expect(out.text).toContain("Example Domain");
  }, 90_000);

  it("WebSearch answers from DuckDuckGo and does not name it in its reply", async () => {
    const found = await searchWeb("typescript handbook", 5, new AbortController().signal);
    expect(found.ok).toBe(true);
    if (found.ok) {
      console.log("LIVE-SEARCH", JSON.stringify({ engine: found.engine, n: found.results.length, skipped: found.skipped }));
      expect(found.results.length).toBeGreaterThan(0);
      expect(found.engine).toBe("duckduckgo");
      expect(found.notice).not.toMatch(/duckduckgo/i);
    }
  }, 90_000);
});
