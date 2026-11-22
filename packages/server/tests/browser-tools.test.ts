import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserController, createBrowserTool, targetSelector } from "../src/browser/controller.js";

const PAGE = `<!doctype html><title>Form</title>
<h1>Sign up</h1>
<label for="who">Your name</label><input id="who">
<select id="plan" aria-label="Plan"><option value="a">A</option><option value="b">B</option></select>
<button id="go" onmouseover="document.title='hovered'" onclick="console.error('clicked ' + document.getElementById('who').value)">Send</button>
<a href="/next">Next page</a>`;

let server: http.Server;
let base = "";
let playwright = true;

beforeAll(async () => {
  try {
    await import("playwright");
  } catch {
    playwright = false;
  }
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Browser tool actions", () => {
  it("turns refs into selectors and leaves selectors alone", () => {
    expect(targetSelector("ref_12")).toBe('[data-vel-ref="ref_12"]');
    expect(targetSelector("#go")).toBe("#go");
  });

  it("reads the page, finds, fills, hovers and reads the console on a real page", async () => {
    if (!playwright) return;
    const browser = new BrowserController();
    const tool = createBrowserTool(browser);
    const call = async (input: Record<string, unknown>): Promise<string> => {
      const out = (await tool.execute(input, {} as never)) as { text: string; isError?: boolean };
      const text = out.text;
      if (out.isError === true) throw new Error(text);
      return text;
    };
    try {
      await call({ action: "navigate", url: base });
      const outline = await call({ action: "read_page" });
      expect(outline).toContain('heading "Sign up"');
      expect(outline).toMatch(/\[ref_\d+\] textbox "Your name"/);
      expect(outline).toMatch(/link "Next page" -> \/next/);

      const found = await call({ action: "find", query: "your name" });
      const ref = /\[(ref_\d+)\]/.exec(found)?.[1];
      expect(ref).toBeDefined();
      await call({ action: "fill", ref, value: "Ada" });
      const plan = /\[(ref_\d+)\] combobox/.exec(await call({ action: "find", query: "plan" }))?.[1];
      await call({ action: "fill", ref: plan, value: "b" });

      const button = /\[(ref_\d+)\] button "Send"/.exec(await call({ action: "find", query: "send" }))?.[1];
      await call({ action: "hover", ref: button });
      expect((await browser.status()).title).toBe("hovered");
      await call({ action: "click", ref: button });
      expect(await call({ action: "console", onlyErrors: true })).toContain("clicked Ada");

      // Refs stay the same on a second read.
      expect(await call({ action: "read_page" })).toContain("[" + ref + "]");
      expect(await call({ action: "find", query: "nothing like this" })).toContain("No element matches");
      await expect(call({ action: "fill", value: "x" })).rejects.toThrow(/needs a ref/);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
