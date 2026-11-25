/**
 * Security plan F5/F6: the API always needs a credential (bearer token or the UI's
 * session cookie), accepts only the server's own origin, protects terminals and the
 * dangerous settings, and no secret travels on a command line.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cookieValue, readApiTokenFile, SESSION_COOKIE, writeApiTokenFile } from "../src/middleware/api-token.js";
import { helpText, parseArgs } from "../src/start.js";
import { freshDir, makeTestApp, type TestApp } from "./helpers.js";

const TOKEN = "hardening-token-" + "x".repeat(32);
const opened: TestApp[] = [];

function secured(extra: { allowedOrigins?: string[]; uiDir?: string } = {}): TestApp {
  const t = makeTestApp({ authToken: TOKEN, ...extra });
  opened.push(t);
  return t;
}

function uiDir(): string {
  const dir = path.join(freshDir("hardening-ui-"), "dist");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>ui</title>", "utf-8");
  return dir;
}

afterAll(async () => {
  for (const t of opened) await t.app.close();
});

const cookie = { cookie: `${SESSION_COOKIE}=${TOKEN}` };
const host = (h: string) => ({ host: h });

describe("credential on loopback", () => {
  it("answers 401 without a credential, 200 with the cookie or the bearer token", async () => {
    const t = secured();
    expect((await t.app.inject({ method: "POST", url: "/api/terminals/none/input", payload: { data: "x" } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/sessions" })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: cookie })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: { authorization: "Bearer " + TOKEN } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie: `${SESSION_COOKIE}=wrong` } })).statusCode).toBe(401);
  });

  it("keeps /api/health open", async () => {
    const t = secured();
    expect((await t.app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  });

  it("serves the UI without a credential and hands the browser an HttpOnly SameSite=Strict cookie", async () => {
    const t = secured({ uiDir: uiDir() });
    const page = await t.app.inject({ method: "GET", url: "/", headers: host("127.0.0.1:4747") });
    expect(page.statusCode).toBe(200);
    const setCookie = String(page.headers["set-cookie"]);
    expect(setCookie).toContain(`${SESSION_COOKIE}=${TOKEN}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    // The cookie it hands out opens the API.
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: { ...host("127.0.0.1:4747"), cookie: setCookie.split(";")[0] ?? "" } })).statusCode).toBe(200);
    // A page asked for through a rebound name gets no cookie (and the host check refuses it first).
    const rebound = await t.app.inject({ method: "GET", url: "/", headers: host("evil.example.com") });
    expect(rebound.statusCode).toBe(403);
    expect(rebound.headers["set-cookie"]).toBeUndefined();
    // Another site can still navigate to the page (a link), the API stays shut.
    const nav = await t.app.inject({ method: "GET", url: "/", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } });
    expect(nav.statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/sessions" })).statusCode).toBe(401);
  });

  it("does not let stale cookies lock the real caller out", async () => {
    const t = secured();
    for (let i = 0; i < 15; i += 1) {
      await t.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie: `${SESSION_COOKIE}=stale${i}` } });
    }
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: { authorization: "Bearer " + TOKEN } })).statusCode).toBe(200);
  });
});

describe("origin policy", () => {
  it("accepts only the server's own origin, not any loopback port", async () => {
    const t = secured();
    const call = (h: string, origin: string) =>
      t.app.inject({ method: "GET", url: "/api/sessions", headers: { ...cookie, host: h, origin } });
    expect((await call("127.0.0.1:4747", "http://localhost:5173")).statusCode).toBe(403);
    expect((await call("127.0.0.1:4747", "http://127.0.0.1:5173")).statusCode).toBe(403);
    expect((await call("127.0.0.1:4747", "http://localhost:4747")).statusCode).toBe(403);
    expect((await call("127.0.0.1:4747", "https://evil.example.com")).statusCode).toBe(403);
    expect((await call("127.0.0.1:4747", "http://127.0.0.1:4747")).statusCode).toBe(200);
    expect((await call("localhost:4747", "http://localhost:4747")).statusCode).toBe(200);
  });

  it("accepts an origin given with allowedOrigins", async () => {
    const t = secured({ allowedOrigins: ["http://localhost:5173"] });
    const res = await t.app.inject({ method: "GET", url: "/api/sessions", headers: { ...cookie, ...host("127.0.0.1:4747"), origin: "http://localhost:5173" } });
    expect(res.statusCode).toBe(200);
  });

  it("refuses a request another site or port made without an Origin", async () => {
    const t = secured();
    for (const site of ["cross-site", "same-site"]) {
      const res = await t.app.inject({ method: "GET", url: "/api/sessions", headers: { ...cookie, "sec-fetch-site": site } });
      expect(res.statusCode).toBe(403);
    }
    expect((await t.app.inject({ method: "GET", url: "/api/sessions", headers: { ...cookie, "sec-fetch-site": "same-origin" } })).statusCode).toBe(200);
  });
});

describe("terminals", () => {
  it("need the credential, and exist only on a server that has one", async () => {
    const t = secured();
    expect((await t.app.inject({ method: "POST", url: "/api/terminals", payload: {} })).statusCode).toBe(401);
    // Authenticated: the guard lets it through; an unknown id is a 404, not a 401/403.
    expect((await t.app.inject({ method: "POST", url: "/api/terminals/nope/input", headers: cookie, payload: { data: "x" } })).statusCode).toBe(404);
    const open = makeTestApp();
    opened.push(open);
    const res = await open.app.inject({ method: "POST", url: "/api/terminals", payload: {} });
    expect(res.statusCode).toBe(403);
    expect((await open.app.inject({ method: "POST", url: "/api/terminals/x/input", payload: { data: "x" } })).statusCode).toBe(403);
  });
});

describe("dangerous settings", () => {
  it("refuses a remote OpenClaw Gateway through the API (owner action only)", async () => {
    const t = secured();
    const put = (payload: unknown) => t.app.inject({ method: "PUT", url: "/api/openclaw", headers: cookie, payload });
    const a = await put({ allowRemote: true });
    expect(a.statusCode).toBe(403);
    expect(a.json()).toMatchObject({ error: { code: "auth.owner_action_required" } });
    expect((await put({ baseUrl: "http://gateway.example.com:18789" })).statusCode).toBe(403);
    expect((await put({ baseUrl: "http://gateway.example.com:18789", allowRemote: true })).statusCode).toBe(403);
    expect((await put({ timeoutMs: 5000 })).statusCode).toBe(200);
  });

  it("asks for confirmation before a provider key can go to another host", async () => {
    const t = secured();
    const payload = { id: "far-away", displayName: "Far Away", baseUrl: "https://api.far.example/v1" };
    const first = await t.app.inject({ method: "POST", url: "/api/providers", headers: cookie, payload });
    expect(first.statusCode).toBe(403);
    const body = first.json() as { error: { code: string; details: { fingerprint: string } } };
    expect(body.error.code).toBe("auth.confirm_required");
    const wrong = await t.app.inject({ method: "POST", url: "/api/providers", headers: { ...cookie, "x-harness-confirm": "0000" }, payload });
    expect(wrong.statusCode).toBe(403);
    const ok = await t.app.inject({ method: "POST", url: "/api/providers", headers: { ...cookie, "x-harness-confirm": body.error.details.fingerprint }, payload });
    expect(ok.statusCode).toBe(201);
    const local = await t.app.inject({ method: "POST", url: "/api/providers", headers: cookie, payload: { id: "on-this-pc", displayName: "Local", baseUrl: "http://127.0.0.1:9/v1" } });
    expect(local.statusCode).toBe(201);
  });
});

describe("api token helpers", () => {
  it("reads the cookie value and the token file", () => {
    expect(cookieValue(`a=1; ${SESSION_COOKIE}=${encodeURIComponent("t o;k")}; b=2`, SESSION_COOKIE)).toBe("t o;k");
    expect(cookieValue("a=1", SESSION_COOKIE)).toBeUndefined();
    const dir = freshDir("hardening-token-");
    expect(readApiTokenFile(dir)).toBeUndefined();
    writeApiTokenFile(dir, "abc");
    expect(readApiTokenFile(dir)).toBe("abc");
  });
});

describe("secrets are not command-line options (F6)", () => {
  it("reads --auth-token-file and --vault-passphrase-file", () => {
    const dir = freshDir("hardening-args-");
    const tokenFile = path.join(dir, "token.txt");
    const passFile = path.join(dir, "pass.txt");
    fs.writeFileSync(tokenFile, "file-token\n", "utf-8");
    fs.writeFileSync(passFile, "file-pass\n", "utf-8");
    const options = parseArgs([`--auth-token-file=${tokenFile}`, "--vault-passphrase-file", passFile, dir]);
    expect(options.authToken).toBe("file-token");
    expect(options.vaultPassphrase).toBe("file-pass");
    expect(options.deprecatedSecretFlags).toEqual([]);
    expect(options.workspace).toBe(path.resolve(dir));
  });

  it("still accepts the old flags but names them for a warning", () => {
    const options = parseArgs(["--auth-token=t", "--vault-passphrase=p"]);
    expect(options.authToken).toBe("t");
    expect(options.deprecatedSecretFlags).toEqual(["--auth-token", "--vault-passphrase"]);
  });

  it("no longer lists the secret flags in the help text", () => {
    const help = helpText();
    expect(help).not.toMatch(/--auth-token=/);
    expect(help).not.toMatch(/--vault-passphrase=/);
    expect(help).toContain("--auth-token-file");
    expect(help).toContain("--vault-passphrase-file");
  });
});
