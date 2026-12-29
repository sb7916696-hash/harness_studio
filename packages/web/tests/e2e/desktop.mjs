#!/usr/bin/env node
/**
 * Browser test of the desktop apps panel (Settings → Routing → Apps), on the built UI served by the real server. The desktop routes are
 * answered by a stateful stand-in with the real response shape (routes/router.ts desktopView), and nothing reaches the real driver: the
 * PUT and POST requests are recorded and answered too, so no real app can be driven by this test. Checks the grant toggle sends its PUT,
 * Connect its POST, the consent switch (desktop control is ON by default, the owner's decision: off and on again), the states ungranted / granted-not-calibrated / ready / not inspectable / unsupported, the model
 * list (usable, locked, selected, level), no sideways overflow at the drawer width and at 390 px, axe, and no page errors. Needs `npm run build`.
 */
import fs from "node:fs";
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
const PORT = 47996;
const shots = path.join(os.tmpdir(), "vel-e2e-desktop-shots");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

const now = Date.now();
const app = (id, name, state, extra = {}) => ({
  id, name, exe: id + ".exe", installed: true, running: state !== "not-running", allowed: !["ungranted", "unsupported"].includes(state), state,
  statusText: "", grantText: "Brings the app's window to the front and types into it.", platform: { supported: true, reason: "" },
  profile: null, lastConnect: null, busy: false, models: null, ...extra,
});
const TEXT = {
  ungranted: "not allowed: Harness-Studio will not touch this app until you allow it",
  granted: "allowed, not connected yet: press Connect to test it with one harmless message",
  ready: "ready (desktop): the router can use it",
  "not-inspectable": "not inspectable: UI Automation shows no text and no message box in this window (3 controls). It may draw its own interface or keep it from accessibility tools. Nothing was typed.",
};
const profile = { insert: "value", send: "enter", input: 'Edit #prompt-textarea "Message ChatGPT"', quietMs: 2500, calibratedAt: now - 3_600_000, verifiedAt: now - 600_000, appVersion: "1.2025.3", newChatShortcut: null, hasModelPicker: true };
const model = (id, usable, extra = {}) => ({ id, label: id, usable, level: "medium", levelBasis: "estimate", ...extra });

const state = {
  platform: { ok: true },
  consent: true,
  // The text the server sends today (routes/router.ts desktopView).
  consentText: "The general switch for windows. While it is on, Harness-Studio may drive your desktop chatbots (Electron DevTools, else UI Automation) and type one short test message into each to connect them. Turn it off and it stays off; each app can also be switched off on its own.",
  apps: [
    app("chatgpt", "ChatGPT Desktop", "ungranted", { statusText: TEXT.ungranted }),
    app("gemini-app", "Gemini (desktop)", "granted", { statusText: TEXT.granted }),
    app("copilot", "Microsoft Copilot With A Rather Long Application Name", "ready", {
      statusText: TEXT.ready, profile,
      models: { at: now - 120_000, models: [model("Model Alpha", true, { selected: true, effortLevels: ["off", "on"] }), model("Model Beta Pro", true, { level: "high", levelBasis: "benchmark" }), model("Model Omega Ultra With A Very Long Label To Wrap Properly", false, { lockedReason: "Requires Pro plan", level: "extra" })] },
    }),
    app("antigravity", "Antigravity", "not-inspectable", { statusText: TEXT["not-inspectable"], lastConnect: { ok: false, status: "not-inspectable", reason: TEXT["not-inspectable"], at: now, stages: [{ stage: "find window", ok: true, detail: '"Antigravity" (pid 4242)', ms: 12 }, { stage: "snapshot", ok: false, detail: "not inspectable", ms: 4300 }] } }),
  ],
};
const calls = [];

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-desktop-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.mkdirSync(shots, { recursive: true });
  const { app: server, ctx } = buildApp({
    workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home,
    dbPath: path.join(home, "h.db"), vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }), uiDir, log: () => undefined,
  });
  ctx.routerSettings.setBrainProvider("mock");
  await server.listen({ host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(15_000);
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/router/desktop**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === "GET") return json(route, state);
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    calls.push({ method, path: url.pathname, body });
    const m = /\/api\/router\/desktop\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
    if (url.pathname.endsWith("/desktop-consent")) state.consent = body.consent;
    else if (m && method === "PUT") {
      const a = state.apps.find((x) => x.id === m[1]);
      a.allowed = body.allowed;
      a.state = body.allowed ? "granted" : "ungranted";
      a.statusText = TEXT[a.state];
    } else if (m && m[2] === "connect") {
      const a = state.apps.find((x) => x.id === m[1]);
      a.state = "ready";
      a.statusText = TEXT.ready;
      a.profile = profile;
    }
    return json(route, state);
  });
  const id = (name) => page.locator('[data-testid="' + name + '"]');
  const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");
  let failed = false;
  const overflowing = () =>
    page.evaluate(() => {
      const drawer = document.querySelector('[data-testid="settings-drawer"]');
      const box = drawer.getBoundingClientRect();
      const bad = [];
      if (drawer.scrollWidth > drawer.clientWidth + 1) bad.push("drawer scrolls sideways by " + (drawer.scrollWidth - drawer.clientWidth));
      for (const el of drawer.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        if (r.right > box.right + 1) bad.push(el.tagName + "." + String(el.className).slice(0, 40) + " right " + Math.round(r.right - box.right) + "px past the drawer");
      }
      const extra = document.documentElement.scrollWidth - window.innerWidth;
      if (extra > 0) bad.push("page scrolls sideways by " + extra);
      return bad.slice(0, 6);
    });

  try {
    await page.goto("http://127.0.0.1:" + PORT + "/");
    await id("app-shell").waitFor();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await id("settings-drawer").waitFor();
    await id("settings-tab-router").click();
    await id("routing-tab-apps").click();
    await id("desktop-panel").waitFor();
    await id("desktop-app-copilot").waitFor();

    // the warning and the consent text, in plain words
    check(/of an app you switched on/.test(await text(id("desktop-warning"))) && /type into it/.test(await text(id("desktop-warning"))) && /never drives a terminal, a browser/.test(await text(id("desktop-warning"))), "the warning is missing");
    check(/The general switch for windows/.test(await text(id("desktop-consent-text"))) && /type one short test message into each/.test(await text(id("desktop-consent-text"))), "the consent text is missing");
    check(await id("desktop-consent").isChecked(), "the consent starts on");

    // each state renders its text
    check((await id("desktop-app-chatgpt").getAttribute("data-state")) === "ungranted" && /not allowed: Harness-Studio will not touch this app until you allow it/.test(await text(id("desktop-status-chatgpt"))), "ungranted text wrong");
    check(await id("desktop-connect-chatgpt").isDisabled(), "Connect must be disabled until the app is allowed");
    check(/allowed, not connected yet: press Connect/.test(await text(id("desktop-status-gemini-app"))), "granted-not-calibrated text wrong");
    check(/ready \(desktop\)/i.test(await text(id("desktop-app-copilot"))) && /input Edit #prompt-textarea/.test(await text(id("desktop-profile-copilot"))) && /sends with enter/.test(await text(id("desktop-profile-copilot"))), "ready text or profile wrong");
    check(/not inspectable: UI Automation shows no text and no message box/.test(await text(id("desktop-status-antigravity"))) && /Nothing was typed/.test(await text(id("desktop-status-antigravity"))), "not inspectable text wrong");
    await id("desktop-app-antigravity").getByRole("button", { name: /details/i }).click();
    check(/snapshot: not inspectable/.test(await text(id("desktop-app-antigravity"))), "stages did not open");

    // what is blocking: the reason, what to do and the app's own words, on the app and in one list that can be copied
    const blocker = { app: "antigravity", name: "Antigravity", kind: "window", code: "NO_INPUT", what: "Antigravity shows no message box to type into. It is probably on a sign-in, welcome or update screen.", fix: "Open Antigravity, sign in and close any welcome or update message, then press Connect again.", said: "no message box found in the window: nothing was typed" };
    const blockers = [{ app: "computer", name: "This computer", kind: "computer", code: "SWITCHED_OFF", what: "Switched off, so never used: Codex (command line).", fix: "Leave them off, or switch on the ones you want." }, blocker];
    await page.route("**/api/router/blockers", (route) => json(route, { blockers, report: "REPORT Fix: " + blocker.fix }));
    state.apps[3].blocker = blocker;
    await id("blocker-window-antigravity").waitFor();
    check(/no message box to type into/.test(await text(id("blocker-window-antigravity"))) && /What to do: Open Antigravity, sign in/.test(await text(id("blocker-window-antigravity"))), "the list must say what is blocking and what to do");
    check(/Switched off, so never used: Codex/.test(await text(id("blocker-computer-computer"))), "what is switched off is named");
    await page.waitForFunction(() => /What to do: Open Antigravity/.test(document.querySelector('[data-testid="desktop-app-antigravity"]').innerText));
    await id("blocker-window-antigravity").locator("summary").click();
    check(/nothing was typed/.test(await text(id("blocker-window-antigravity"))), "the exact message opens");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await id("blockers-panel").getByTestId("copy-button").click();
    await page.waitForFunction(async () => (await navigator.clipboard.readText()).startsWith("REPORT Fix: Open Antigravity"));
    check((await overflowing()).length === 0, "the list must not overflow: " + (await overflowing()).join("; "));
    await id("blockers-panel").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "blockers.png") });
    blockers.length = 0;
    delete state.apps[3].blocker;
    await id("blockers-none").waitFor();

    // the model list: usable, locked, selected, level
    const models = id("desktop-models-copilot").locator('[data-testid="desktop-model"]');
    check((await models.count()) === 3, "three models expected");
    const m1 = await text(models.nth(0));
    check(/Model Alpha/.test(m1) && /selected/i.test(m1) && /usable/i.test(m1) && /MEDIUM \(est\.\)/i.test(m1) && /effort: off \/ on/.test(m1), "first model wrong: " + m1);
    check(/Model Beta Pro/.test(await text(models.nth(1))) && /HIGH/i.test(await text(models.nth(1))) && !/\(est\.\)/i.test(await text(models.nth(1))), "benchmark level wrong");
    const m3 = await text(models.nth(2));
    check(/locked: Requires Pro plan/i.test(m3) && /EXTRA/i.test(m3) && (await models.nth(2).getAttribute("data-usable")) === "no", "locked model wrong: " + m3);

    // the consent switch sends its PUT: off, then on again
    await id("desktop-consent").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="desktop-consent"]').checked);
    check(calls.some((c) => c.method === "PUT" && c.path.endsWith("/api/router/desktop-consent") && c.body.consent === false), "the consent-off PUT was not sent");
    await id("desktop-consent").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="desktop-consent"]').checked);
    check(calls.some((c) => c.method === "PUT" && c.path.endsWith("/api/router/desktop-consent") && c.body.consent === true), "the consent PUT was not sent");

    // the grant toggle sends its PUT, Connect its POST
    await id("desktop-allow-chatgpt").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="desktop-app-chatgpt"]').getAttribute("data-state") === "granted");
    check(calls.some((c) => c.method === "PUT" && c.path.endsWith("/api/router/desktop/chatgpt") && c.body.allowed === true), "the grant PUT was not sent");
    await id("desktop-connect-chatgpt").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="desktop-app-chatgpt"]').getAttribute("data-state") === "ready");
    check(calls.some((c) => c.method === "POST" && c.path.endsWith("/api/router/desktop/chatgpt/connect")), "the Connect POST was not sent");
    await id("desktop-allow-chatgpt").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="desktop-app-chatgpt"]').getAttribute("data-state") === "ungranted");
    check(calls.some((c) => c.method === "PUT" && c.body && c.body.allowed === false), "the revoke PUT was not sent");

    check((await overflowing()).length === 0, "overflows at the drawer width: " + (await overflowing()).join("; "));
    await id("desktop-panel").screenshot({ path: path.join(shots, "desktop-1280.png") });

    // axe
    await page.evaluate(axeSource);
    const violations = await page.evaluate(async () => {
      const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
    });
    if (violations.length > 0) console.log("axe:\n  " + violations.join("\n  "));
    check(violations.length === 0, "accessibility problems, listed above");

    // 390 px
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(400);
    check((await overflowing()).length === 0, "overflows at 390px: " + (await overflowing()).join("; "));
    await id("desktop-panel").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "desktop-390.png") });
    await page.setViewportSize({ width: 1280, height: 860 });

    // unsupported platform: a plain sentence, switches disabled
    state.platform = { ok: false, reason: "unsupported on this platform (linux): the desktop driver uses Windows UI Automation; macOS (AX) and Linux (AT-SPI) drivers are not built yet" };
    for (const a of state.apps) {
      a.platform = { supported: false, reason: state.platform.reason };
      a.state = "unsupported";
      a.statusText = "unsupported on this platform: " + state.platform.reason;
    }
    await page.waitForSelector('[data-testid="desktop-unsupported"]', { timeout: 8000 });
    check(/Unsupported on this platform: unsupported on this platform \(linux\)/.test(await text(id("desktop-unsupported"))), "unsupported text wrong");
    check((await id("desktop-consent").isDisabled()) && (await id("desktop-connect-copilot").isDisabled()), "controls must be disabled when unsupported");
    check(/unsupported on this platform/.test(await text(id("desktop-app-copilot"))), "the app card must say unsupported");

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("screenshots in " + shots);
    console.log("E2E desktop PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E desktop FAIL: " + (error instanceof Error ? error.message : String(error)));
    await page.screenshot({ path: path.join(shots, "failure.png") }).catch(() => undefined);
    console.error("  screenshot " + path.join(shots, "failure.png"));
  } finally {
    await browser.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

main();
