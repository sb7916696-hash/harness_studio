/**
 * Selecting a button and a nav element on a real page (Playwright Chromium, local server only): the HTML, CSS (computed and matched
 * rules), accessible name, ancestry and page identity are captured, and the planted secrets are not.
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";
import { buildSelectionPayload, selectionToPrompt } from "../src/browser/selection-payload.js";

const PAGE = `<!doctype html><html><head><title>Shop</title><style>
body{margin:0;font-family:sans-serif}
nav.main{position:absolute;left:0;top:0;width:600px;height:60px;background:#102030;display:flex;gap:12px;align-items:center}
nav.main a{color:#fff;padding:8px}
button.buy{position:absolute;left:20px;top:120px;width:160px;height:48px;background:#0064c8;color:#fff;border-radius:6px;border:0}
</style></head><body>
<nav class="main" id="top" aria-label="Main navigation"><a href="/home">Home</a><a href="/docs?token=NAVTOKEN123456">Docs</a></nav>
<button class="buy" id="buy" data-api-key="PLANTED-KEY-0001" onclick="steal()" aria-label="Buy now">Buy now sk-abcdefghijklmnopqrstuvwx</button>
<input id="pw" type="password" value="PLANTED-PASSWORD" style="position:absolute;left:20px;top:220px;width:200px;height:30px">
<script>document.cookie="sessionKey=PLANTED-COOKIE-77"; localStorage.setItem("authToken","PLANTED-STORAGE-88");</script>
</body></html>`;

let playwright = true;
let server: http.Server;
let origin = "";
let controller: BrowserController;

beforeAll(async () => {
  try {
    await import("playwright");
  } catch {
    playwright = false;
    return;
  }
  server = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
  controller = new BrowserController();
  await controller.navigate(origin);
}, 60_000);

afterAll(async () => {
  if (controller !== undefined) await controller.close();
  if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
}, 60_000);

describe("selecting real elements", () => {
  it("captures a button: tag, id, classes, name, html, computed styles, matched CSS and page identity", async () => {
    if (!playwright) return;
    const s = await controller.select(60, 140);
    expect(s).not.toBeNull();
    expect(s).toMatchObject({ tag: "button", id: "buy", title: "Shop" });
    expect(s!.url).toBe(origin);
    expect(s!.classes).toContain("buy");
    expect(s!.selector).toMatch(/#buy|button/);
    expect(s!.a11y?.role).toBe("button");
    expect(s!.a11y?.name).toBe("Buy now");
    expect(s!.html).toContain("<button");
    expect(s!.html).toContain('class="buy"');
    expect(s!.styles.backgroundColor).toMatch(/0,\s*100,\s*200/);
    expect(s!.styles.borderRadius).toBe("6px");
    expect(s!.matchedRules?.rules.some((r) => /button\.buy/.test(r.selector) && /border-radius/.test(r.css))).toBe(true);
    expect(s!.ancestors?.[0]?.tag).toBe("body");
  });

  it("captures a nav element with its children's HTML and its own layout styles", async () => {
    if (!playwright) return;
    const s = await controller.select(500, 30); // empty area of the nav bar
    expect(s).toMatchObject({ tag: "nav", id: "top" });
    expect(s!.a11y?.name).toBe("Main navigation");
    expect(s!.html).toContain('href="/home"');
    expect(s!.styles.display).toBe("flex");
    expect(s!.matchedRules?.rules.some((r) => /nav\.main/.test(r.selector) && /flex/.test(r.css))).toBe(true);
  });

  it("never lets planted secrets (attribute, text, URL token, password field, cookie, storage) into the selection or the prompt", async () => {
    if (!playwright) return;
    for (const point of [[60, 140], [500, 30], [60, 235], [40, 30]] as const) {
      const s = await controller.select(point[0], point[1]);
      expect(s).not.toBeNull();
      const payload = buildSelectionPayload(s!, "Recreate this component");
      const everything = JSON.stringify(s) + JSON.stringify(payload) + selectionToPrompt(payload, { imageAttached: true });
      expect(everything).not.toMatch(/PLANTED|NAVTOKEN|sk-abcdefghij|steal\(\)|sessionKey|authToken/);
      expect(everything).toContain("untrusted DATA");
    }
  });

  it("does not capture the whole document by default", async () => {
    if (!playwright) return;
    const s = await controller.select(60, 140);
    expect(s!.html.length).toBeLessThanOrEqual(1200 + 2000); // the raw capture is bounded; the payload cuts it further
    expect(buildSelectionPayload(s!, "x").element.outer_html.length).toBeLessThanOrEqual(1200);
    expect(JSON.stringify(s)).not.toContain("<!doctype");
    expect(JSON.stringify(s)).not.toContain("<html");
  });
});
