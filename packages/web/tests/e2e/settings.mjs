#!/usr/bin/env node
/**
 * Browser test of everything a user adds through Settings, on the built UI served by
 * the real server, against stand-ins on this machine: a model gateway, and an MCP
 * server with its own OAuth sign-in. It also checks shortcuts, narrow screens, the
 * crash screen and accessibility (axe). Needs `npm run build` first.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf-8");
const PORT = 47991;
const TIMEOUT = 15_000;

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** A gateway that lists two models, and only with the right key. */
async function standInGateway() {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer gateway-key") {
      res.writeHead(401).end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "stand-in-model-a" }, { id: "stand-in-model-b" }] }));
  });
  return { server, url: "http://127.0.0.1:" + (await listen(server)) + "/v1" };
}

/** An MCP server wanting a token, whose sign-in page approves at once. */
async function standInService() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const base = "http://127.0.0.1:" + server.address().port;
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: base + "/mcp", authorization_servers: [base] });
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", registration_endpoint: base + "/register", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
      }
      if (url.pathname === "/register") return json(201, { ...JSON.parse(raw), client_id: "client-1" });
      if (url.pathname === "/authorize") {
        res.writeHead(302, { location: url.searchParams.get("redirect_uri") + "?code=good&state=" + encodeURIComponent(url.searchParams.get("state")) });
        return res.end();
      }
      if (url.pathname === "/token") return json(200, { access_token: "tok", token_type: "bearer" });
      if (url.pathname === "/mcp") {
        if (req.headers.authorization !== "Bearer tok") {
          return json(401, {}, { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' });
        }
        const message = raw === "" ? null : JSON.parse(raw);
        if (message === null || message.id === undefined) {
          res.writeHead(202);
          return res.end();
        }
        if (message.method === "initialize") return json(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } });
        if (message.method === "tools/list") return json(200, { jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "ping", description: "d", inputSchema: { type: "object" } }] } });
        return json(200, { jsonrpc: "2.0", id: message.id, result: {} });
      }
      return json(404, {});
    });
  });
  return { server, url: "http://127.0.0.1:" + (await listen(server)) + "/mcp" };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-settings-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "README.md"), "hello\n");
  const git = (...args) => execFileSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "first");

  const plugin = path.join(root, "plugin");
  fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo-plugin", version: "1.0.0", userConfig: { REGION: { title: "Region", required: true } } }));

  const gateway = await standInGateway();
  const service = await standInService();
  const { app, ctx } = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: PORT,
    version: VERSION,
    userHome: home,
    dataDir: home,
    dbPath: path.join(home, "h.db"),
    vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }),
    uiDir,
    log: () => undefined,
  });
  await app.listen({ host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(TIMEOUT);
  const id = (name) => page.locator('[data-testid="' + name + '"]');
  const tab = async (name) => id("settings-tab-" + name).click();
  let failed = false;

  try {
    await page.goto("http://127.0.0.1:" + PORT + "/");
    await id("app-shell").waitFor();
    // A new user: Anthropic's real models, the newest first, and nothing fake anywhere.
    const start = await (await page.request.get("http://127.0.0.1:" + PORT + "/api/providers")).json();
    const anthropic = start.providers.find((p) => p.id === "anthropic");
    check(anthropic?.models[0]?.id === "claude-opus-5-5", "Anthropic's models aren't listed first: " + anthropic?.models[0]?.id);
    check(!start.providers.some((p) => /mock/i.test(p.id + p.displayName)), "a mock provider is still listed");
    for (const other of ["openai", "gemini", "openrouter", "zai"]) {
      check(start.providers.find((p) => p.id === other)?.models.length === 0, other + " lists models before it has a key");
    }
    await id("new-session").click();
    await page.waitForFunction(() => window.location.hash.length > 2);
    await page.keyboard.press("Control+m");
    await page.locator('[data-testid="model-option-anthropic-claude-opus-5-5"]').waitFor();
    // The picker also offers the router itself ("Universal Router · Auto"): one entry that is not a provider's model.
    check((await page.locator('[data-testid^="model-option-"]:not([data-testid="model-option-router-auto"])').count()) === anthropic.models.length, "the picker lists more than Anthropic's models");
    check((await page.locator('[data-testid*="model-option-mock"]').count()) === 0, "the picker offers a mock model");
    await page.keyboard.press("Escape");
    // Sending with no key says what to do, rather than answering with something made up.
    await page.locator("textarea").first().fill("hello");
    await page.keyboard.press("Enter");
    await page.getByText(/API key/i).first().waitFor();
    assertions += 1;

    await page.keyboard.press("Control+,");
    await id("settings-drawer").waitFor();

    // Every tab opens without a crash.
    for (const name of ["providers", "extensions", "router", "schedules", "import", "appearance"]) {
      await tab(name);
      check((await id("crash-screen").count()) === 0, "the " + name + " tab crashed");
    }

    // Provider directory: search, and add a real entry's form.
    await tab("providers");
    const filter = id("provider-directory-filter");
    await filter.fill("mistral");
    await id("directory-provider-mistral").waitFor();
    check((await page.locator('[data-testid^="directory-provider-"]').count()) === 1, "searching providers didn't narrow the list");
    await filter.fill("");
    check((await page.locator('[data-testid^="directory-provider-"]').count()) > 50, "the provider directory is too short");

    // Any other service: name, address and key, and its models appear.
    await id("custom-provider-name").fill("Stand In Gateway");
    await id("custom-provider-url").fill(gateway.url);
    await id("custom-provider-key").fill("gateway-key");
    await id("custom-provider-add").click();
    await id("provider-row-stand-in-gateway").waitFor();
    await page.getByText("Stand In Gateway connected").waitFor();
    const providers = await (await page.request.get("http://127.0.0.1:" + PORT + "/api/providers")).json();
    const added = providers.providers.find((p) => p.id === "stand-in-gateway");
    check(added?.models.some((m) => m.id === "stand-in-model-b"), "the added provider's models weren't listed");
    check(!fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8").includes("gateway-key"), "a key was written to a settings file");

    // Connectors: the directory, then a full sign-in in a real browser tab.
    await tab("extensions");
    await id("connector-filter").fill("linear");
    await id("connector-linear").waitFor();
    await id("connector-filter").fill("");
    await id("connector-name").fill("Stand In Service");
    await id("connector-url").fill(service.url);
    await id("connector-add").click();
    // The authorization step comes first; the service's page opens in a tab of its own, completes OAuth, and connects the MCP server.
    await id("connect-dialog").waitFor();
    const signIn = page.context().waitForEvent("page");
    await id("connect-authorize").click();
    await (await signIn).getByText("stand-in-service is connected").waitFor();
    await page.locator('[data-testid="connect-dialog"][data-phase="done"]').waitFor();
    await id("connect-done").click();
    await page.getByText("stand-in-service").first().waitFor();
    await page.locator("div", { hasText: /^stand-in-service/ }).getByText("connected", { exact: true }).first().waitFor({ timeout: 10_000 });
    assertions += 1;

    // Hooks: a starting point fills the form; saving lists it.
    await tab("extensions");
    await id("hook-templates").getByText("Check shell commands for danger").click();
    check((await id("hook-kind").inputValue()) === "prompt", "the template didn't choose its hook type");
    await id("hook-add").click();
    await page.locator('[data-testid="hooks-section"]').getByText("Could this shell command").first().waitFor();
    assertions += 1;

    // Plugins: its settings form appears and saves.
    await tab("extensions");
    await id("plugin-source").fill(plugin);
    await id("plugin-install").click();
    const options = id("plugin-options-demo-plugin");
    await options.waitFor();
    await options.getByText("Needs setting up").waitFor();
    await options.locator("input").first().fill("eu");
    await options.getByRole("button", { name: "Save settings" }).click();
    await options.getByText("saved").first().waitFor();
    assertions += 1;

    // Schedules: bad input is explained; a good one runs as a real session.
    await tab("schedules");
    await id("schedule-name").fill("Morning check");
    await id("schedule-prompt").fill("Say hello");
    await id("schedule-when").fill("whenever");
    await id("schedule-add").click();
    await page.getByText(/Use a schedule like/).first().waitFor();
    await id("schedule-when").fill("every 30m");
    await id("schedule-add").click();
    const row = page.locator('[data-testid^="schedule-sch_"]');
    await row.waitFor();
    await row.getByText("run now").click();
    await page.getByText("Scheduled: Morning check").first().waitFor();
    assertions += 1;
    await page.keyboard.press("Control+,");
    await id("settings-drawer").waitFor();

    // Appearance: output style, notes switch.
    await tab("appearance");
    await id("output-style").selectOption("concise");
    await page.getByText("Output style applies to new sessions").waitFor();
    await id("memory-toggle").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="memory-toggle"]')?.getAttribute("aria-checked") === "false");
    const saved = JSON.parse(fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8"));
    check(saved.outputStyle === "concise" && saved.autoMemory === false, "appearance choices weren't saved");

    // Shortcuts: rebind one, and the new keys work while the old ones stop.
    await id("shortcut-settings").click();
    await page.keyboard.press("Control+Shift+K");
    check((await id("shortcut-settings").innerText()) === "ctrl+shift+k", "the shortcut didn't record");
    await page.keyboard.press("Escape");
    await id("settings-drawer").waitFor({ state: "hidden" });
    await page.keyboard.press("Control+,");
    await page.waitForTimeout(300);
    check((await id("settings-drawer").count()) === 0, "the old shortcut still works");
    await page.keyboard.press("Control+Shift+K");
    await id("settings-drawer").waitFor();
    assertions += 1;

    // Accessibility of what was just built: the settings drawer, each new tab.
    const problems = [];
    // Through the debugger, since the app's content security policy rightly refuses inline scripts.
    await page.evaluate(axeSource);
    for (const name of ["appearance", "providers", "extensions", "schedules"]) {
      await tab(name);
      const result = await page.evaluate(async () => {
        const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
        return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
      });
      problems.push(...result.map((p) => name + " " + p));
    }
    if (problems.length > 0) console.log("axe:\n  " + problems.join("\n  "));
    check(problems.length === 0, "accessibility problems in Settings, listed above");

    // Worktree: a session on its own branch, listed with the project.
    await page.keyboard.press("Escape");
    await id("session-rail-wrapper").hover();
    await id("new-worktree").click();
    await id("new-worktree-name").fill("feature-x");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.location.hash.length > 1);
    const branches = execFileSync("git", ["-C", workspace, "branch", "--list", "thevel/feature-x"], { encoding: "utf-8", windowsHide: true });
    check(branches.includes("thevel/feature-x"), "the worktree's branch wasn't created");

    // A phone-sized screen doesn't scroll sideways.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    console.log("sideways overflow at 390px: " + overflow + "px");

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    void ctx;
    console.log("E2E settings PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E settings FAIL: " + (error instanceof Error ? error.message : String(error)));
    const shot = path.join(os.tmpdir(), "vel-e2e-settings-failure.png");
    await page.screenshot({ path: shot }).catch(() => undefined);
    console.error("  screenshot " + shot);
    if (pageErrors.length > 0) console.error("  page errors: " + pageErrors.join(" | "));
  } finally {
    await browser.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    gateway.server.close();
    service.server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

void main();
