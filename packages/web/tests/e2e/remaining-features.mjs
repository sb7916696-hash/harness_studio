#!/usr/bin/env node
/**
 * Real browser, built UI, real server (scripted MockProvider, throwaway home and workspace, local fixture pages):
 *   - the shell appears before the slow provider list does, and every panel that waits shows a loading state that goes away;
 *   - Settings, Routing, Autopilot: the "Connect apps automatically" switch is saved on the server and survives a reload;
 *   - the Browser panel: loading state, back, forward, reload, tabs, search through the engine chain (the search engine is
 *     answered by this test: nothing leaves the machine), Ctrl+L;
 *   - an agent's Browser tool drives the same harness browser, and a shell command aimed at the user's browser is refused.
 * Routes that would look at this computer (inventory, router ranking, desktop apps, scan) are answered by stand-ins, so no
 * installed app or agent is run. Needs `npm run build`.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf-8");
const PORT = 47998;
const shots = path.join(os.tmpdir(), "vel-e2e-remaining-shots");
delete process.env.HARNESS_AUTO_CONNECT;

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(probe, label, timeout = 15_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await sleep(100);
  }
  throw new Error("timed out waiting for " + label);
}

/** Local pages. Each answers after a moment, so the panel's loading state can be seen. */
async function startPages() {
  const server = http.createServer((req, res) => {
    const name = (req.url ?? "/").slice(1) || "home";
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Fixture " + name + "</title><body style='font:32px sans-serif'><h1>Fixture " + name + "</h1><a href='/next'>next</a>");
    }, 900);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: "http://127.0.0.1:" + server.address().port + "/" };
}

/** Stand-ins for the routes that would look at this computer. */
function standIn(pathname, method, url) {
  if (pathname === "/api/router/cli") return { lastKey: null, preparing: null, cooldowns: [], decisions: [], preview: { easy: [], medium: [], hard: [] }, connections: [] };
  if (pathname === "/api/router/ranking") return { level: url.searchParams.get("level"), candidates: [], leftOut: "" };
  if (pathname.startsWith("/api/router/desktop")) return { platform: { ok: true }, consent: true, consentText: "On by default.", apps: [] };
  if (pathname === "/api/inventory/candidates") return { candidates: [] };
  if (pathname === "/api/inventory") return { apps: [], warnings: [] };
  if (pathname === "/api/router/scan" && method === "POST") return { ok: true };
  return undefined;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-remaining-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.mkdirSync(shots, { recursive: true });
  const pages = await startPages();
  const registry = testRegistry();
  const provider = new MockProvider({
    scripts: [
      [{ type: "tool", name: "Browser", input: { action: "navigate", url: pages.base + "agent" } }, { type: "finish", reason: "tool_use" }],
      // xdg-open does not exist on Windows: nothing could open even if the guard failed there.
      [{ type: "tool", name: "Bash", input: { command: "xdg-open http://127.0.0.1:1/" } }, { type: "finish", reason: "tool_use" }],
      [{ type: "text", chunks: ["opened in the harness browser"] }, { type: "finish", reason: "stop" }],
    ],
  });
  registry.register(provider);
  const { app, ctx } = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: PORT,
    version: VERSION,
    userHome: home,
    dataDir: home,
    dbPath: path.join(home, "h.db"),
    vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }),
    registry,
    catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
    uiDir,
    log: () => undefined,
  });
  await app.listen({ host: "127.0.0.1", port: PORT });
  const newSession = async (title) => (await app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: workspace, title, providerId: "mock", modelId: "mock-scripted", mode: "bypass" } })).json().id;
  const other = await newSession("Second session");
  const sessionId = await newSession("Remaining features");

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  page.setDefaultTimeout(20_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));

  /** GET paths to answer late, in milliseconds. */
  const slow = new Map();
  const answered = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const delay = method === "GET" ? slow.get(url.pathname) : undefined;
    if (delay !== undefined) await (typeof delay === "number" ? sleep(delay) : delay);
    answered.push(url.pathname);
    const body = standIn(url.pathname, method, url);
    if (body !== undefined) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch(() => undefined);
    return route.continue().catch(() => undefined);
  });

  const T = (id) => page.locator('[data-testid="' + id + '"]');
  const shown = [];
  /** Opens something with its reads delayed: every named loading state must appear, then go away. */
  const loads = async (label, paths, open, ids, ms = 1500) => {
    for (const p of paths) slow.set(p, ms);
    // Watched from before the click: on a busy machine the click itself can take longer than the delay.
    const waits = ids.map((id) => T(id).first().waitFor({ state: "visible", timeout: 8_000 }).then(() => { shown.push(id); return null; }, () => label + ": " + id + " never showed"));
    await open();
    const missing = (await Promise.all(waits)).filter((w) => w !== null);
    if (missing.length > 0) throw new Error(missing.join("; "));
    assertions += ids.length;
    await page.screenshot({ path: path.join(shots, "loading-" + label + ".png") });
    await Promise.all(ids.map((id) => T(id).first().waitFor({ state: "detached" }).catch(() => { throw new Error(label + ": " + id + " never went away"); })));
    for (const p of paths) slow.delete(p);
  };

  let failed = false;
  try {
    // ---- the shell does not wait for the slow lists ----
    // Held back until their loading states were seen, however slow the computer is.
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    slow.set("/api/providers", held);
    slow.set("/api/mcp", held);
    slow.set("/api/sessions", 2_000);
    const started = Date.now();
    await page.goto("http://127.0.0.1:" + PORT + "/#/s/" + sessionId);
    await T("app-shell").waitFor();
    check(!answered.includes("/api/providers"), "the shell should appear before the provider list is answered (after " + (Date.now() - started) + " ms)");
    check((await T("session-rail").count()) === 0, "the session rail stays away until the sessions are there");
    await T("session-rail").waitFor();
    await page.keyboard.press("Control+m");
    await T("model-skeleton").waitFor();
    check((await page.getByText("No models match.").count()) === 0, "no 'No models match' while the lists are still being read");
    await page.screenshot({ path: path.join(shots, "loading-boot.png") });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await T("settings-drawer").waitFor();
    await T("settings-tab-providers").click();
    await T("providers-skeleton").waitFor();
    await T("settings-tab-extensions").click();
    await T("mcp-skeleton").waitFor();
    answer();
    await T("mcp-skeleton").waitFor({ state: "detached" });
    check((await T("mcp-add").count()) === 1, "the MCP form appears once the list is here");
    await T("settings-tab-providers").click();
    await T("provider-row-mock").waitFor();
    check((await T("providers-skeleton").count()) === 0, "the providers skeleton goes away");
    slow.clear();
    // The drawer keeps its tab while closed: back to the first one.
    await T("settings-tab-appearance").click();
    await T("settings-close").click();

    // ---- loading a session ----
    // The rail shows titles while the pointer is on it.
    const openRow = async (title) => {
      await T("session-rail").hover();
      await T("session-row").filter({ hasText: title }).first().click();
    };
    await loads("session", ["/api/sessions/" + other], () => openRow("Second session"), ["session-skeleton"]);
    await openRow("Remaining features");

    // ---- every settings tab ----
    await loads("appearance", ["/api/global-home"], () => page.getByRole("button", { name: /^settings/i }).first().click(), ["global-home-skeleton"]);
    const tab = (name) => () => T("settings-tab-" + name).click();
    // Connectors, MCP servers, language servers, skills, plugins and hooks share one page.
    await loads("extensions", ["/api/connectors", "/api/lsp", "/api/extensions", "/api/extensions/marketplaces"], tab("extensions"), ["connectors-skeleton", "lsp-skeleton", "skills-skeleton", "plugins-skeleton", "marketplaces-skeleton", "hooks-skeleton"]);
    await loads("schedules", ["/api/schedules"], tab("schedules"), ["schedules-skeleton"]);
    await loads("import", ["/api/extensions/import/claude"], tab("import"), ["import-skeleton"]);
    await T("settings-tab-appearance").click();
    await loads("directory", ["/api/providers/directory"], tab("providers"), ["directory-skeleton"]);

    // ---- every routing screen ----
    // Routing is locked until the router has a key to think with.
    await T("settings-tab-router").click();
    await page.getByText("Routing is locked").waitFor();
    await T("settings-tab-appearance").click();
    ctx.routerSettings.setBrainProvider("mock");
    await page.reload();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await loads("live", ["/api/router/cli", "/api/performance", "/api/router/ranking", "/api/autopilot"], tab("router"), ["live-skeleton", "quota-skeleton", "ranking-skeleton", "autopilot-line-loading"]);
    const routing = (name) => () => T("routing-tab-" + name).click();
    await loads("autopilot", ["/api/autopilot", "/api/router/auto-connect"], routing("autopilot"), ["autopilot-skeleton"]);
    // The Routing screen reads the router once when it opens, so it is opened afresh with that read delayed.
    await loads("apps", ["/api/router"], async () => {
      await T("settings-tab-appearance").click();
      await T("settings-tab-router").click();
      await T("routing-tab-apps").click();
    }, ["apps-skeleton"]);
    await T("routing-tab-live").click();
    await loads("desktop", ["/api/router/desktop"], routing("apps"), ["desktop-skeleton"]);
    await loads("models", ["/api/router/pool"], routing("models"), ["models-skeleton"]);
    await loads("inventory", ["/api/inventory", "/api/inventory/candidates"], routing("inventory"), ["inventory-skeleton"]);
    await loads("brain", ["/api/openclaw"], routing("brain"), ["brain-skeleton"]);
    await loads("tasks", ["/api/tasks"], routing("tasks"), ["tasks-skeleton"]);
    await loads("outcomes", ["/api/outcomes"], routing("outcomes"), ["outcomes-skeleton"]);
    await loads("performance", ["/api/performance"], routing("performance"), ["performance-skeleton"]);
    await loads("benchmarks", ["/api/benchmarks"], routing("benchmarks"), ["benchmarks-skeleton"]);
    check((await page.locator('[data-testid="settings-drawer"] [data-skeleton]').count()) === 0, "nothing is left loading on the benchmarks tab");

    // ---- a failed read says so and offers another try, instead of spinning ----
    let fail = true;
    await page.route("**/api/schedules", (route) => (fail ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "x", message: "schedules are broken" } }) }) : route.fallback()));
    await T("settings-tab-schedules").click();
    await page.getByText("schedules are broken").first().waitFor();
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("Nothing scheduled.").waitFor();
    check(true, "retry after a failed read");

    // ---- the switch for automatic connections ----
    const serverSwitch = async () => (await app.inject({ method: "GET", url: "/api/router/auto-connect" })).json();
    const openAutopilot = async () => {
      await T("settings-tab-router").click();
      await T("routing-tab-autopilot").click();
      await T("auto-connect-toggle").waitFor();
    };
    await openAutopilot();
    check((await T("auto-connect-toggle").isChecked()) && (await serverSwitch()).autoConnect === true, "automatic connections start on");
    await T("auto-connect-toggle").click();
    await until(async () => (await serverSwitch()).autoConnect === false, "the switch to be saved off");
    check((await serverSwitch()).effective === false, "off must be what applies");
    check(JSON.parse(fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8")).router.autoConnect === false, "the choice is in the user's settings file");
    await page.reload();
    await T("app-shell").waitFor();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await openAutopilot();
    check(!(await T("auto-connect-toggle").isChecked()), "off survives a reload");
    await T("auto-connect").screenshot({ path: path.join(shots, "auto-connect-off.png") });
    await T("auto-connect-toggle").click();
    await until(async () => (await serverSwitch()).autoConnect === true, "the switch to be saved on");
    check(await T("auto-connect-toggle").isChecked(), "on again");
    await page.evaluate(axeSource);
    const violations = await page.evaluate(async () => {
      const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
    });
    check(violations.length === 0, "accessibility problems on the autopilot tab: " + violations.join("; "));
    await T("settings-close").click();

    // ---- the harness browser ----
    const address = T("browser-address");
    const at = (suffix) => until(async () => (await address.inputValue()).endsWith(suffix), "the address to end with " + suffix);
    await T("toggle-browser").click();
    await T("browser-empty").waitFor();
    check(/own browser/.test(await T("browser-empty").innerText()), "the empty panel says whose browser it is");
    const go = async (text) => {
      await address.click();
      await address.fill(text);
      await address.press("Enter");
    };
    // All three show only until the page is there: watched for together from before it is asked for, or a quick page hides the last one.
    const signs = Promise.all(["browser-loading", "browser-progress", "browser-skeleton"].map((name) => T(name).waitFor()));
    signs.catch(() => undefined);
    await go(pages.base + "a");
    await signs;
    await page.screenshot({ path: path.join(shots, "browser-loading.png") });
    await T("browser-frame").waitFor();
    await T("browser-loading").waitFor({ state: "detached" });
    check((await T("browser-progress").count()) === 0, "the progress bar goes away");
    await until(async () => (await T("browser-tabs").innerText()).includes("Fixture a"), "the page title in its tab");
    check(true, "navigated");
    await go(pages.base + "b");
    await T("browser-loading").waitFor();
    await T("browser-loading").waitFor({ state: "detached" });
    await at("/b");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await at("/a");
    check(true, "back");
    await page.getByRole("button", { name: "Forward", exact: true }).click();
    await at("/b");
    check(true, "forward");
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await T("browser-loading").waitFor();
    await T("browser-loading").waitFor({ state: "detached" });
    check((await ctx.browser.status()).url === pages.base + "b", "reload keeps the page");
    await T("browser-tab-new").click();
    await until(async () => (await T("browser-tab").count()) === 2, "a second tab");
    await go(pages.base + "c");
    await until(async () => (await T("browser-tabs").innerText()).includes("Fixture c"), "the second tab's page");
    await T("browser-tab").first().click();
    await at("/b");
    check(true, "switched tab");
    await T("browser-tab-close").nth(1).click();
    await until(async () => (await T("browser-tab").count()) === 1, "the tab to close");
    check(true, "closed tab");

    // Search words go to the harness's own web search and its results page. The search is answered here: nothing leaves the machine.
    const asked = [];
    ctx.browser.setWebSearch(async (query) => {
      asked.push(query);
      return [{ title: "A harness browser result", url: pages.base + "result", snippet: "words about the harness browser" }];
    });
    await page.locator('[data-testid="browser-surface"]').focus();
    await page.keyboard.press("Control+l");
    check(await address.evaluate((node) => node === document.activeElement), "Ctrl+L focuses the address bar");
    await page.keyboard.type("harness browser words");
    await page.keyboard.press("Enter");
    const found = await until(async () => { const text = await ctx.browser.readText().catch(() => ""); return text.includes("A harness browser result") ? text : null; }, "the results page");
    check(found.includes("words about the harness browser") && asked.join() === "harness browser words", "it searched for: " + asked.join());
    await until(async () => (await address.inputValue()) === "harness browser words", "the address bar to keep the words");
    await T("work-panel").screenshot({ path: path.join(shots, "browser-search.png") });
    await T("work-panel-close").click();

    // ---- the agent uses the same browser, and may not open the user's ----
    const input = T("composer-input");
    await input.fill("open the agent page");
    await input.press("Enter");
    await page.getByText("opened in the harness browser", { exact: true }).waitFor();
    check((await ctx.browser.status()).url === pages.base + "agent", "the agent's Browser tool drove the harness browser: " + (await ctx.browser.status()).url);
    const first = provider.requests[0];
    check(first.tools.some((t) => t.name === "Browser" && /never the user.s own browser/.test(t.description)), "the agent is offered the Browser tool");
    const results = provider.requests.at(-1).messages.flatMap((m) => m.blocks).filter((b) => b.kind === "tool_result").map((b) => ({ error: b.isError, text: b.content.map((c) => c.text ?? "").join("") }));
    check(results.some((r) => !r.error && r.text.includes("Now at " + pages.base + "agent")), "the browser result: " + JSON.stringify(results));
    check(results.some((r) => r.error && /would open the user's own browser/.test(r.text)), "the shell command must be refused: " + JSON.stringify(results));
    // The panel opened by itself when the agent used the browser.
    await at("/agent");
    await T("browser-frame").waitFor();
    await page.screenshot({ path: path.join(shots, "browser-agent.png") });
    check(pageErrors.length === 0, "page errors: " + pageErrors.join(" | "));
    console.log("loading states seen: " + shown.join(", "));
    console.log("screenshots in " + shots);
    console.log("E2E remaining-features PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    const shot = path.join(shots, "failure.png");
    await page.screenshot({ path: shot }).catch(() => undefined);
    console.error("E2E remaining-features FAIL: " + error.message + "\n  screenshot " + shot);
    if (pageErrors.length > 0) console.error("  page errors: " + pageErrors.join(" | "));
  } finally {
    await browser.close().catch(() => undefined);
    await ctx.browser.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    pages.server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

await main();
