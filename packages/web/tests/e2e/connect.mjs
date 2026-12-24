#!/usr/bin/env node
/**
 * Real browser, built UI, real server, no outside service:
 *   - connecting an app: the authorization step, the service's own page in a new tab, back to "connected"; a pasted token for a
 *     service without such a page; leaving halfway connects nothing;
 *   - the plan over the message box folds and stays folded;
 *   - "no credits" from a provider is told at once, in the same colour as the rest of the conversation;
 *   - the Browser panel: typing in order on the page, and typing into the comment on a picked element.
 * Needs `npm run build`.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";

const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
const PORT = 47997;
const shots = path.join(os.tmpdir(), "vel-e2e-connect-shots");
let assertions = 0;
const check = (ok, message) => { assertions += 1; if (!ok) throw new Error(message); };
const until = async (probe, label, timeout = 15_000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) { const v = await probe(); if (v) return v; }
  throw new Error("timed out waiting for " + label);
};

/** An app with a sign-in page of its own, the same app without one, and a page with a text field. */
async function startService() {
  const state = { redirect: "", oauth: true };
  const server = http.createServer((req, res) => {
    const base = "http://127.0.0.1:" + server.address().port;
    const url = new URL(req.url, base);
    const json = (code, body, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const p = url.pathname;
      if (p === "/field") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Field</title><body style='margin:0'><input id=box style='position:absolute;left:100px;top:100px;width:400px;height:40px'><button id=buy style='position:absolute;left:100px;top:300px;width:200px;height:50px'>Buy now</button>");
      if (p.startsWith("/.well-known/oauth-protected-resource") && state.oauth) return json(200, { resource: base + "/mcp", authorization_servers: [base] });
      if (p === "/.well-known/oauth-authorization-server" && state.oauth) return json(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", registration_endpoint: base + "/register", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
      if (p === "/register") return json(201, { ...JSON.parse(raw), client_id: "c1" });
      if (p === "/authorize") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Allow</title><a id=allow href='" + url.searchParams.get("redirect_uri") + "?code=good&state=" + encodeURIComponent(url.searchParams.get("state")) + "'>Allow Harness-Studio</a>");
      if (p === "/token") return json(200, { access_token: "tok-1", token_type: "bearer", expires_in: 3600 });
      if (p !== "/mcp") return json(404, {});
      if (req.headers.authorization !== "Bearer tok-1") return json(401, {}, state.oauth ? { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' } : {});
      const m = raw === "" ? null : JSON.parse(raw);
      if (m?.id === undefined) return res.writeHead(202).end();
      const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } : m.method === "tools/list" ? { tools: [{ name: "ping", description: "d", inputSchema: { type: "object" } }] } : {};
      return json(200, { jsonrpc: "2.0", id: m.id, result });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, state, base: "http://127.0.0.1:" + server.address().port };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-connect-"));
const home = path.join(root, "home");
const workspace = path.join(root, "project");
fs.mkdirSync(home);
fs.mkdirSync(workspace);
fs.mkdirSync(shots, { recursive: true });
const service = await startService();
const registry = testRegistry();
registry.register(new MockProvider({
  scripts: [
    [{ type: "tool", name: "TodoWrite", input: { todos: [{ content: "Set up the project", status: "completed" }, { content: "Create the pages", status: "in_progress" }, { content: "Test it", status: "pending" }] } }, { type: "finish", reason: "tool_use" }],
    [{ type: "error", kind: "payment_required", detail: "Insufficient Balance" }],
  ],
}));
const { app, ctx } = buildApp({
  workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home, dbPath: path.join(home, "h.db"),
  vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }), registry, uiDir, log: () => undefined,
  catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
});
await app.listen({ host: "127.0.0.1", port: PORT });
const session = (await app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: workspace, title: "Connect", providerId: "mock", modelId: "mock-scripted", mode: "bypass" } })).json().id;
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
// The connector list is the real one; GitHub and Netlify are answered by the local service.
await page.route("**/api/connectors", async (route) => {
  if (route.request().method() !== "POST") return route.continue();
  const body = route.request().postDataJSON();
  return route.continue({ postData: JSON.stringify({ ...body, url: service.base + "/mcp", transport: "streamable-http" }) });
});
await page.route(/\/api\/(router\/(cli|ranking|desktop|scan)|inventory)/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
const T = (id) => page.locator('[data-testid="' + id + '"]');
const servers = async () => (await app.inject({ method: "GET", url: "/api/mcp" })).json().servers;
let failed = false;
try {
  await page.goto("http://127.0.0.1:" + PORT + "/#/s/" + session, { waitUntil: "domcontentloaded" });
  await T("composer-input").waitFor();
  if (await T("setup-dialog").count() > 0) await page.keyboard.press("Escape");

  // ---- the browser panel: letters in order, and the comment on an element ----
  await T("toggle-browser").click();
  await T("browser-address").fill(service.base + "/field");
  await T("browser-address").press("Enter");
  await T("browser-frame").waitFor();
  await until(async () => (await ctx.browser.status()).url === service.base + "/field", "the page");
  const at = async (x, y) => {
    const box = await T("browser-frame").boundingBox();
    const size = await ctx.browser.status();
    await page.mouse.click(box.x + (x / size.width) * box.width, box.y + (y / size.height) * box.height);
  };
  await at(200, 120);
  const words = "the quick brown fox jumps @ 42 lazy dogs";
  await page.keyboard.type(words);
  const typed = () => ctx.browser.page.evaluate("document.getElementById('box').value");
  await until(async () => (await typed()).length >= words.length, "all letters: " + (await typed()));
  check((await typed()) === words, "letters arrived as: " + (await typed()));
  await T("browser-pick").click();
  await at(200, 325);
  await T("browser-selection-card").waitFor();
  await T("browser-comment").click();
  await page.keyboard.type("Make it green");
  check((await T("browser-comment").inputValue()) === "Make it green", "the comment holds: " + (await T("browser-comment").inputValue()));
  check((await typed()) === words, "typing a comment must not reach the page");
  await page.screenshot({ path: path.join(shots, "pick.png") });
  await T("browser-selection-add").click();
  const prompt = await until(async () => await T("composer-input").inputValue(), "the prompt");
  check(prompt.startsWith("Make it green") && prompt.includes("Buy now") && prompt.length < 1_400, "a short prompt, got " + prompt.length + " characters:\n" + prompt);
  await T("composer-input").fill("");
  await T("work-panel-close").click();

  // ---- the plan folds; no credits is told at once in the usual colour ----
  await T("composer-input").fill("build the pages");
  const sent = Date.now();
  await T("composer-input").press("Enter");
  const told = page.locator('[data-testid="provider-message"], [data-testid="assistant-text"]').filter({ hasText: "Insufficient credits" }).first();
  await told.waitFor();
  check(Date.now() - sent < 10_000, "no credits took " + (Date.now() - sent) + " ms");
  check(!/stream error/.test(await told.innerText()), "message: " + (await told.innerText()));

  check((await told.evaluate((el) => getComputedStyle(el).color)) === (await page.evaluate(() => { const e = document.createElement("i"); e.className = "text-fg"; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c; })), "the message has the colour of the conversation");
  await T("live-plan").waitFor();
  check(await T("todo-item").first().isVisible(), "the plan is open at first");
  await page.screenshot({ path: path.join(shots, "plan-open.png") });
  await T("plan-fold").click();
  check(!(await T("todo-item").first().isVisible()) && (await T("plan-current").innerText()) === "Create the pages", "folded, it shows the current step");
  await page.screenshot({ path: path.join(shots, "plan-folded.png") });
  await page.reload({ waitUntil: "domcontentloaded" });
  await T("live-plan").waitFor();
  check((await T("plan-fold").getAttribute("aria-expanded")) === "false", "it stays folded after a reload");
  check((await page.getByText("Provider stream error").count()) === 0, "no technical words in the saved message");
  await T("plan-fold").click();
  check(await T("todo-item").first().isVisible(), "it opens again");

  // ---- connecting an app that has a sign-in page ----
  await T("open-settings").click();
  await T("settings-tab-extensions").click();
  await T("connector-filter").waitFor();
  await T("connector-add-netlify").click();
  await T("connect-dialog").waitFor();
  check((await servers()).every((s) => s.name !== "netlify"), "nothing is connected before the user authorizes");
  await page.screenshot({ path: path.join(shots, "connect-ask.png") });
  let opened = context.waitForEvent("page");
  await T("connect-authorize").click();
  let tab = await opened;
  await T("connect-waiting").waitFor();
  await page.screenshot({ path: path.join(shots, "connect-waiting.png") });
  // Left halfway: it is not on the list any more.
  await T("connect-cancel").click();
  await until(async () => (await servers()).every((s) => s.name !== "netlify"), "a cancelled connection to go");
  await tab.close();
  await T("connector-add-netlify").click();
  opened = context.waitForEvent("page");
  await T("connect-authorize").click();
  tab = await opened;
  await tab.locator("#allow").click();
  await tab.getByText("netlify is connected").waitFor();
  await page.locator('[data-testid="connect-dialog"][data-phase="done"]').waitFor();
  await page.screenshot({ path: path.join(shots, "connect-done.png") });
  await T("connect-done").click();
  await until(async () => /connected/i.test(await T("connector-status-netlify").innerText()), "the list to say connected");

  // ---- one that takes a token ----
  service.state.oauth = false;
  await T("connector-add-github").click();
  check((await T("connect-token-link").getAttribute("href")).startsWith("https://github.com/settings/"), "where to make the token");
  await page.screenshot({ path: path.join(shots, "connect-token.png") });
  await T("connect-token").fill("wrong");
  await T("connect-token-save").click();
  await T("connect-failure").waitFor();
  await T("connect-token").fill("tok-1");
  await T("connect-token-save").click();
  await page.locator('[data-testid="connect-dialog"][data-phase="done"]').waitFor();
  check(!fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8").includes("tok-1"), "the token is not in a settings file");
  console.log("connect: " + assertions + " assertions passed; pictures in " + shots);
} catch (error) {
  failed = true;
  console.error("FAILED: " + error.message);
  await page.screenshot({ path: path.join(shots, "failed.png") }).catch(() => undefined);
} finally {
  await browser.close();
  await ctx.browser.close();
  await app.close();
  service.server.closeAllConnections();
  service.server.close();
}
try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* still in use on Windows */ }
process.exit(failed ? 1 : 0);
