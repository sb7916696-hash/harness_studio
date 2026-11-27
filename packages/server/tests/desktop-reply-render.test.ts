/**
 * What a chat renders is what the harness must read back (class: LOCAL-FIXTURE, no AI app). A private headless Chromium that this
 * test starts itself shows fixed pages shaped like chat markdown (highlighted code, a read-only code editor, a long history), and
 * the product's DevTools driver reads them. Skipped when Playwright's Chromium is not installed.
 */
import fs from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseReply } from "../src/router/cli-text.js";
import { CdpDriver } from "../src/router/desktop/cdp-driver.js";
import { freePort } from "../src/router/desktop/cdp-launch.js";
import { fenced, parseFileBlocks } from "../src/router/desktop/file-reply.js";
import { contentLines, extractReply, findInput } from "../src/router/desktop/heuristics.js";

const available = (() => {
  try { return fs.existsSync(chromium.executablePath()); } catch { return false; }
})();

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Every token in its own element, the way a syntax highlighter renders code. */
const highlighted = (code: string) => code.split(/([{}[\]:,<>=/])/).filter((t) => t !== "").map((t) => (t.trim() === "" ? t : "<span class=\"hl\">" + esc(t) + "</span>")).join("");

const CONTENT = "<!doctype html>\n<html>\n  <body>\n    <form id=\"f\"><input name=\"t\"></form>\n    <ul>\n      <li>a  b</li>\n    </ul>\n" + Array.from({ length: 150 }, (_, i) => "    <p>line " + i + " with `ticks`, *stars*, _under_ and \\ backslash</p>\n").join("") + "  </body>\n</html>\n";
const call = (file: string) => "<tool_call>" + JSON.stringify({ name: "Write", arguments: { file_path: file, content: CONTENT } }) + "</tool_call>";

const composer = "<div style=\"height:60px\"><div role=\"textbox\" contenteditable=\"true\" aria-label=\"Message\" style=\"height:50px;white-space:pre-wrap\"></div></div>";
const page_ = (body: string) => "<!doctype html><title>Fixture</title><body style=\"margin:0\"><main style=\"height:400px;overflow:auto\">" + body + "</main>" + composer + "</body>";

describe.skipIf(!available)("reading rendered chat replies over DevTools (local fixture in a private headless Chromium)", () => {
  let browser: Browser;
  let page: Page;
  let driver: CdpDriver;

  beforeAll(async () => {
    const port = await freePort();
    browser = await chromium.launch({ args: ["--remote-debugging-port=" + port] });
    page = await browser.newPage();
    driver = new CdpDriver({ endpoints: async () => [{ port, pid: 0, exe: "fixture" }] });
  }, 60_000);

  afterAll(async () => {
    driver?.close();
    await browser?.close();
  });

  const read = async (html: string, limits?: { maxNodes?: number; maxChars?: number }) => {
    await page.setContent(html);
    const win = (await driver.listWindows({ exe: "fixture" })).find((w) => w.title === "Fixture")!;
    return driver.snapshot(win, limits);
  };
  const callsOf = (html: string) => read(html).then((s) => ({ snap: s, ...parseReply(extractReply([], contentLines(s.nodes), "build it", new Set()).text) }));

  it("a highlighted code block is one piece of text, so a long file in a command survives", async () => {
    const block = "<pre><div><div><span>json</span><button aria-label=\"Copy\">Copy code</button></div><div><code style=\"white-space:pre\">" + highlighted(call("index.html") + "\n" + call("b.html")) + "</code></div></div></pre>";
    const { calls } = await callsOf(page_("<p>Here are the files.</p>" + block));
    expect(calls.map((c) => (c.args as { file_path: string }).file_path)).toEqual(["index.html", "b.html"]);
    for (const c of calls) expect((c.args as { content: string }).content).toBe(CONTENT);
  }, 60_000);

  it("code shown in a read-only editor (one element per line) is read as text, not taken for a message box", async () => {
    const lines = (call("index.html") + "\n" + call("b.html")).split("\n").map((l) => "<div>" + highlighted(l) + "</div>").join("");
    const editor = "<div role=\"textbox\" aria-readonly=\"true\" contenteditable=\"false\" aria-multiline=\"true\" style=\"white-space:pre\">" + lines + "</div>";
    const { snap, calls } = await callsOf(page_("<p>Here.</p>" + editor));
    expect(calls).toHaveLength(2);
    expect((calls[1]!.args as { content: string }).content).toBe(CONTENT);
    expect(findInput(snap.nodes)?.node.name).toBe("Message");
  }, 60_000);

  it("a rendered reply naming files above code blocks is read back as those files", async () => {
    const block = (code: string) => "<pre><div><div><span>html</span><button>Copy code</button></div><div><code style=\"white-space:pre\">" + highlighted(code) + "</code></div></div></pre>";
    const html = "<p>Here.</p><p>File: <code>index.html</code></p>" + block(CONTENT) + "<p><strong>File: todo.js</strong></p><pre><code>export const a = 1;\n</code></pre><p>Open it with <code>npm test</code>.</p>";
    const snap = await read(page_(html));
    const codes = new Set(contentLines(snap.nodes.filter((n) => n.code === true)));
    const shown = extractReply([], contentLines(snap.nodes), "build it", new Set()).lines.map((l) => (codes.has(l) ? fenced(l) : l)).join("\n");
    expect(parseFileBlocks(shown).files).toEqual([{ path: "index.html", content: CONTENT }, { path: "todo.js", content: "export const a = 1;\n" }]);
  }, 60_000);

  it("a chat longer than the read limits keeps its newest text and its message box", async () => {
    const history = Array.from({ length: 300 }, (_, i) => "<p>old message number " + i + "</p>").join("");
    const snap = await read(page_(history + "<p>the newest answer</p>"), { maxNodes: 60 });
    const text = contentLines(snap.nodes);
    expect(snap.truncated).toBe(true);
    expect(text.at(-1)).toBe("the newest answer");
    expect(text).not.toContain("old message number 0");
    expect(findInput(snap.nodes)?.node.name).toBe("Message");
    const byChars = await read(page_(history + "<p>the newest answer</p>"), { maxChars: 500 });
    expect(contentLines(byChars.nodes).at(-1)).toBe("the newest answer");
    expect(findInput(byChars.nodes)?.node.name).toBe("Message");
  }, 60_000);
});
