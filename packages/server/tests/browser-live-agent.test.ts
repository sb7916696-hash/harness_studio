/** The agent's browser on a real page: its cursor, dragging, the page's own questions, late updates, a phone's size and several steps in one call. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserController, createBrowserTool } from "../src/browser/controller.js";

const PAGE = `<!doctype html><title>Board</title><h1>Board</h1>
<div id=a style="width:200px;height:120px;border:1px solid"><div id=card draggable=true style="width:80px;height:30px">Buy milk</div></div>
<div id=b style="width:200px;height:120px;border:1px solid" aria-label=Done role=list></div>
<input aria-label="New task"><button id=add>Add</button><button id=del>Delete</button><button id=boom>Break</button><p id=out></p>
<script>
const $ = (id) => document.getElementById(id);
$("card").ondragstart = (e) => e.dataTransfer.setData("text", "card");
$("b").ondragover = (e) => e.preventDefault();
$("b").ondrop = (e) => { e.preventDefault(); $("b").append($("card")); $("out").textContent = "dropped"; };
$("add").onclick = () => setTimeout(() => { $("out").textContent = "added " + document.querySelector("input").value; }, 400);
$("del").onclick = () => { $("out").textContent = confirm("Delete this task?") ? "deleted" : "kept"; };
$("boom").onclick = () => { throw new Error("it broke"); };
</script>`;

const playwright = await import("playwright").then(() => true, () => false);
let server: http.Server;
let base = "";
beforeAll(async () => {
  server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!playwright)("the agent's browser", () => {
  it("shows where it acts, drags, answers the page and works in batches", async () => {
    const browser = new BrowserController();
    const tool = createBrowserTool(browser);
    const raw = async (input: Record<string, unknown>) => (await tool.execute(input, {} as never)) as { text: string; isError?: boolean };
    const call = async (input: Record<string, unknown>): Promise<string> => {
      const out = await raw(input);
      if (out.isError === true) throw new Error(out.text);
      return out.text;
    };
    try {
      // Opening a page already shows what is on it.
      const first = await call({ action: "navigate", url: base });
      expect(first).toMatch(/button "Add"/);
      const card = /\[(ref_\d+)\][^\n]*Buy milk[^\n]*\(draggable\)/.exec(first)?.[1];
      const done = /\[(ref_\d+)\] list "Done"/.exec(first)?.[1];
      expect(card).toBeDefined();
      expect(done).toBeDefined();

      await call({ action: "drag", ref: card, to: done });
      expect(await call({ action: "read_text" })).toContain("dropped");
      const pointer = (await browser.status()).agent;
      expect(pointer).toMatchObject({ action: "drop" });
      expect(pointer!.y).toBeGreaterThan(150);

      // The page's own question stops the click there; nothing is answered for the user or the agent.
      expect(await call({ action: "click", selector: "#del" })).toMatch(/The page asks \(confirm\).*Delete this task\?/);
      expect((await browser.status()).question).toMatchObject({ type: "confirm", message: "Delete this task?" });
      expect(await browser.screenshot().then(() => "answered at once")).toBe("answered at once");
      await call({ action: "answer", accept: false });
      expect(await call({ action: "read_text" })).toContain("kept");
      await call({ action: "click", selector: "#del" });
      await call({ action: "answer", accept: true });
      expect(await call({ action: "read_text" })).toContain("deleted");
      await expect(call({ action: "answer", accept: true })).rejects.toThrow(/not asking anything/);

      // Several steps in one call, with a phone's size; the first that fails stops the rest and says so.
      const batch = await call({ action: "batch", steps: [{ action: "resize", width: 390, height: 844 }, { action: "fill", selector: "input", value: "tea" }, { action: "click", selector: "#add" }, { action: "wait", seconds: 0.6 }, { action: "read_text" }] });
      expect(batch).toContain("added tea");
      expect(await browser.status()).toMatchObject({ width: 390, height: 844 });
      await browser.setViewport(1000, 700); // the panel moved meanwhile: used when the phone view ends
      expect((await browser.status()).width).toBe(390);
      await call({ action: "resize" });
      expect(await browser.status()).toMatchObject({ width: 1000, height: 700 });
      const stopped = await raw({ action: "batch", steps: [{ action: "hover", selector: "#add" }, { action: "fill", value: "x" }, { action: "click", selector: "#add" }] });
      expect(stopped.isError).toBe(true);
      expect(stopped.text).toMatch(/1\. hover: ok[\s\S]*fill needs[\s\S]*1 of the steps/);

      // An error the page did not catch is in the console.
      await call({ action: "click", selector: "#boom" });
      expect(await call({ action: "console", onlyErrors: true })).toContain("Uncaught it broke");
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("shows what a page changes by itself a moment later", async () => {
    const browser = new BrowserController();
    try {
      await browser.open(base);
      await browser.screenshot();
      await browser.clickSelector("#add");
      const before = (await browser.screenshot())!;
      const revision = (await browser.status()).revision;
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect((await browser.status()).revision).toBeGreaterThan(revision);
      expect((await browser.screenshot())!.equals(before)).toBe(false);
      // Two pictures asked for at once are one capture, never an error.
      const [a, b] = await Promise.all([browser.screenshot(), browser.screenshot()]);
      expect(a!.length).toBeGreaterThan(0);
      expect(b!.length).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
