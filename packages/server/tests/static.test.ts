/**
 * Phase 9 static-UI suite: the built SPA is served from the same origin as the
 * API, with SPA fallback, traversal protection and hardening headers.
 */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { freshDir, makeTestApp, type TestApp } from "./helpers.js";

const uiRoot = path.join(freshDir("harness-ui-"), "dist");
fs.mkdirSync(path.join(uiRoot, "assets"), { recursive: true });
fs.writeFileSync(
  path.join(uiRoot, "index.html"),
  '<!doctype html><html><body><div id="root">harness-ui-shell</div></body></html>',
  "utf-8",
);
fs.writeFileSync(path.join(uiRoot, "assets", "app-abc123.js"), "export const ok = true;\n", "utf-8");
fs.writeFileSync(path.join(uiRoot, ".env"), "SECRET=do-not-serve\n", "utf-8");
fs.writeFileSync(path.join(path.dirname(uiRoot), "secret.txt"), "outside\n", "utf-8");

const app: TestApp = makeTestApp({ uiDir: uiRoot });

afterAll(async () => {
  await app.app.close();
});

describe("static UI serving (Phase 9)", () => {
  it("serves index.html at / with hardening headers", async () => {
    const response = await app.app.inject({ method: "GET", url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(response.body).toContain("harness-ui-shell");
  });

  it("serves hashed assets as immutable JavaScript", async () => {
    const response = await app.app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/javascript");
    expect(response.headers["cache-control"]).toContain("immutable");
    expect(response.body).toContain("export const ok");
  });

  it("falls back to index.html for client routes", async () => {
    const response = await app.app.inject({ method: "GET", url: "/sessions/abc/settings" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("harness-ui-shell");
  });

  it("returns 404 for a missing asset instead of the HTML shell", async () => {
    const response = await app.app.inject({ method: "GET", url: "/assets/missing.js" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/json");
  });

  it("never serves API paths from disk", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/unknown" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.body).not.toContain("harness-ui-shell");
  });

  it("rejects traversal and dotfiles", async () => {
    for (const url of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/.env", "/assets/../../../secret.txt"]) {
      const response = await app.app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(404);
    }
  });

  it("answers HEAD / without a body", async () => {
    const response = await app.app.inject({ method: "HEAD", url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
  });
});
