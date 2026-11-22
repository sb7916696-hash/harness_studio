/**
 * The routes behind the Browser panel's "what will be sent" preview and its element picture, with a fake browser (no Chromium).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserSelection } from "@harness-studio/shared";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.app.close();
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const selection: BrowserSelection = {
  url: "https://example.com/login",
  title: "Login",
  selector: "#go",
  tag: "button",
  id: "go",
  classes: [],
  role: null,
  name: "Go",
  text: "Go key sk-abcdefghijklmnopqrstuvwx",
  html: '<button id="go" data-token="T">Go</button>',
  rect: { x: 1, y: 2, width: 30, height: 20 },
  styles: { display: "block" },
  crop: { available: true, width: 38, height: 28, reason: null },
};

function withBrowser(current: BrowserSelection | null, crop: Buffer | null): TestApp {
  const test = makeTestApp();
  apps.push(test);
  (test.ctx as unknown as { browser: unknown }).browser = { currentSelection: () => current, currentCrop: () => crop };
  return test;
}

describe("selection prompt route", () => {
  it("builds the exact redacted block, from the server's own selection, and reports the picture", async () => {
    const test = withBrowser(selection, PNG);
    const res = await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: { instruction: "Make it green", includeImage: true } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { prompt: string; redactions: number; image: { available: boolean; width: number; bytes: number }; payload: { source: string } };
    expect(body.prompt.startsWith("Make it green")).toBe(true);
    expect(body.prompt).toContain("selector: #go");
    expect(body.prompt).toContain("A cropped screenshot of this element (38x28) is attached.");
    expect(body.prompt).not.toMatch(/sk-abc/);
    expect(body.prompt).toContain('data-token=\\"[redacted]\\"');
    expect(body.redactions).toBeGreaterThanOrEqual(2);
    expect(body.image).toMatchObject({ available: true, width: 38, bytes: PNG.length });
    expect(body.payload.source).toBe("browser_selection");
  });

  it("does not mention a picture when the model cannot take images", async () => {
    const test = withBrowser(selection, PNG);
    const res = await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: { instruction: "x" } });
    const body = res.json() as { prompt: string; image: { available: boolean } };
    expect(body.prompt).not.toContain("is attached");
    expect(body.image.available).toBe(true); // it exists; whether it is attached is the caller's choice
  });

  it("says why there is no picture", async () => {
    const test = withBrowser({ ...selection, crop: { available: false, width: 0, height: 0, reason: "the element is a cross-origin frame whose pixels cannot be redacted" } }, null);
    const res = await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: { instruction: "x", includeImage: true } });
    const body = res.json() as { prompt: string; image: { available: boolean; reason: string } };
    expect(body.image.available).toBe(false);
    expect(body.image.reason).toMatch(/cross-origin/);
    expect(body.prompt).toContain("No element screenshot: the element is a cross-origin frame");
    expect(body.prompt).not.toContain("is attached");
  });

  it("refuses when nothing is selected, and validates the body", async () => {
    const test = withBrowser(null, null);
    expect((await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: { instruction: "x" } })).statusCode).toBe(400);
    expect((await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: { instruction: "x".repeat(5000) } })).statusCode).toBe(400);
    expect((await test.app.inject({ method: "POST", url: "/api/browser/selection/prompt", payload: {} })).statusCode).toBe(400);
  });

  it("serves the crop as a PNG, and 204 when there is none", async () => {
    const some = withBrowser(selection, PNG);
    const res = await some.app.inject({ method: "GET", url: "/api/browser/selection/crop" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(Buffer.from(res.rawPayload).equals(PNG)).toBe(true);
    const none = withBrowser(null, null);
    expect((await none.app.inject({ method: "GET", url: "/api/browser/selection/crop" })).statusCode).toBe(204);
  });
});
