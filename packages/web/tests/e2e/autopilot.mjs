#!/usr/bin/env node
/**
 * Browser test of Settings → Routing → Autopilot (and the one-line status on the Live tab), on the built UI served by the real server.
 * Only GET /api/autopilot is answered by the test, with bodies shaped exactly like the real route's (autopilot/service.ts AutopilotStatus
 * with its Report): a first run (nothing yet), a run in progress, a full report (ok, skipped and failed steps; new apps and models at every
 * level and basis; all three kinds of waiting item) and a quiet one. The consent PUT goes to the real server (its settings live in a temp
 * home); POST /api/autopilot/run is recorded and answered by the test, because the real one would scan this machine. Checks every state's
 * text, that the toggle sends PUT {desktop} and Run now sends POST, no sideways overflow at the drawer width and at 390 px, axe, no page errors.
 * Needs `npm run build`.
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
const PORT = 47995;
const shots = path.join(os.tmpdir(), "vel-e2e-autopilot-shots");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

const now = Date.now();
const step = (id, status, durationMs, summary, details = {}) => ({ step: id, status, durationMs, summary, details });
const FULL_STEPS = [
  step("scan", "ok", 2850, "29 apps found (16 with a command line, 8 with a window)"),
  step("inventory", "ok", 14043, "715 models in 16 apps, 5 with effort options"),
  step("benchmarks", "ok", 22313, "4 source(s) refreshed, 1 failed (lmarena) (no data yet)"),
  step("levels", "ok", 22, "715 models: 318 measured, 209 estimated, 188 unmeasured; 5 new"),
  step("cli-wiring", "failed", 61000, "0 of 2 connected through the usual ladder: Codex CLI not signed in, Gemini CLI not signed in"),
  step("desktop-wiring", "skipped", 1, "desktop consent is off: 7 desktop app(s) left alone"),
  step("brain", "skipped", 0, "the OpenClaw brain is off (nothing to check)"),
  step("report", "ok", 3, "report saved; failed: cli-wiring"),
];
const LONG_KEY = "opencode/a-very-long-model-identifier-from-some-gateway-with-many-parts-and-a-version-2026-05-01-preview";
const report = (over = {}) => ({
  trigger: "schedule", startedAt: now - 120_000, finishedAt: now - 60_000, durationMs: 60_000, steps: FULL_STEPS,
  new: {
    firstRun: false,
    apps: [{ id: "agent-a", name: "Agent A" }, { id: "chatbox", name: "Chatbox" }],
    models: [
      { key: "agent-a/small", appId: "agent-a", modelId: "small", level: "low", basis: "estimated" },
      { key: "agent-a/mid", appId: "agent-a", modelId: "mid", level: "medium", basis: "unmeasured" },
      { key: "agent-a/big", appId: "agent-a", modelId: "big", level: "high", basis: "measured" },
      { key: "agent-a/huge", appId: "agent-a", modelId: "huge", level: "max", basis: "measured" },
      { key: LONG_KEY, appId: "opencode", modelId: "a-very-long", level: "extra", basis: "manual" },
    ],
  },
  levels: { total: 715, measured: 318, estimated: 209, unmeasured: 187, manual: 1 },
  facts: { desktopApps: 7, signInNeeded: [], failingSources: [] },
  ...over,
});
const base = { scheduled: true, running: false, desktopConsent: false, intervalMs: 900_000, lastRunAt: now - 120_000, nextRunAt: now + 780_000 };
const STATES = {
  first: { ...base, lastRunAt: null, nextRunAt: now + 20_000, report: null, new: null, waiting: [] },
  running: { ...base, running: true, report: null, new: null, waiting: [] },
  full: {
    ...base, report: report(), new: report().new,
    waiting: [
      { kind: "sign-in", appId: "codex", text: "Codex CLI needs you to sign in (open it once and log in); THE-VEL cannot do that for you." },
      { kind: "desktop-consent", text: "7 desktop apps are on this computer but desktop consent is off, so THE-VEL leaves them alone." },
      { kind: "source-failing", text: "Benchmark source lmarena has failed 3 times in a row (HTTP 503); its earlier data is kept." },
    ],
  },
  quiet: { ...base, desktopConsent: true, report: report({ steps: FULL_STEPS.map((s) => (s.status === "failed" ? { ...s, status: "ok", summary: "2 of 2 connected" } : s)), new: { firstRun: false, apps: [], models: [] } }), new: { firstRun: false, apps: [], models: [] }, waiting: [] },
  unscheduled: { ...base, scheduled: false, nextRunAt: null, report: null, new: null, waiting: [] },
};

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-autopilot-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.mkdirSync(shots, { recursive: true });
  const { app } = buildApp({
    workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home,
    dbPath: path.join(home, "h.db"), vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }), uiDir, log: () => undefined,
  });
  await app.listen({ host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(15_000);
  let current = "first";
  const posts = [];
  const puts = [];
  await page.route("**/api/autopilot", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(STATES[current]) });
  });
  await page.route("**/api/autopilot/run", (route) => {
    posts.push(route.request().method());
    return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ started: true, ...STATES.running }) });
  });
  page.on("request", (r) => {
    if (r.url().endsWith("/api/autopilot/consent")) puts.push({ method: r.method(), body: r.postData() });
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
  const reload = async (state) => {
    current = state;
    await page.reload();
    await id("app-shell").waitFor();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await id("settings-drawer").waitFor();
    await id("settings-tab-router").click();
  };
  const openTab = async () => {
    await id("routing-tab-autopilot").click();
    await id("autopilot-tab").waitFor();
  };

  try {
    await page.goto("http://127.0.0.1:" + PORT + "/");
    await reload("first");

    // Live tab: the one-line status, first run
    await id("autopilot-line").waitFor();
    check(/has not run yet; its first check is coming/.test(await text(id("autopilot-line"))), "live line (first run): " + (await text(id("autopilot-line"))));

    // first run: honest empty states
    await openTab();
    check(/No run has finished yet/.test(await text(id("autopilot-empty"))), "first-run empty text missing");
    check(/Nothing yet: the first run has not finished/.test(await text(id("autopilot-new"))), "first-run 'new' text missing");
    check(/Nothing is known yet/.test(await text(id("autopilot-waiting"))), "first-run 'waiting' text missing");
    check(/No run yet\./.test(await text(id("autopilot-times"))) && /Next run about/.test(await text(id("autopilot-times"))), "first-run times: " + (await text(id("autopilot-times"))));
    check((await id("autopilot-consent-toggle").isChecked()) === false, "consent must start off");
    check(/may bring my consented desktop apps to the front and type a short test message into them/.test(await text(id("autopilot-consent"))), "consent sentence missing");

    // running
    await reload("running");
    await openTab();
    check(/Running…/.test(await text(id("autopilot-run"))) && (await id("autopilot-run").isDisabled()), "Run now must show Running… and be disabled");
    await id("routing-tab-live").click();
    check(/checking this computer now/.test(await text(id("autopilot-line"))), "live line (running)");

    // full report: every step, every level, every basis, every waiting kind
    await reload("full");
    await openTab();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="autopilot-step"]').length === 8);
    const steps = id("autopilot-step");
    const s0 = await text(steps.nth(0));
    check(/ok/i.test(s0) && /Find apps/.test(s0) && /2\.9 s/.test(s0) && /29 apps found/.test(s0), "scan row: " + s0);
    const s4 = await text(steps.nth(4));
    check(/failed/i.test(s4) && /Connect command-line apps/.test(s4) && /61\.0 s/.test(s4) && /not signed in/.test(s4), "cli row: " + s4);
    const s5 = await text(steps.nth(5));
    check(/skipped/i.test(s5) && /desktop consent is off: 7/.test(s5), "desktop row: " + s5);
    check((await steps.nth(4).getAttribute("data-status")) === "failed", "failed step attribute");
    check(/715 models: 318 measured by benchmarks, 209 estimated from the name, 187 unmeasured, 1 set by you/.test(await text(id("autopilot-levels"))), "levels line: " + (await text(id("autopilot-levels"))));
    check(/Last run .*\(1\.0 s|Last run .*60\.0 s/.test(await text(id("autopilot-times"))), "last run text: " + (await text(id("autopilot-times"))));
    check(/Agent A/i.test(await text(id("autopilot-new-apps"))) && /Chatbox/i.test(await text(id("autopilot-new-apps"))), "new apps");
    const models = id("autopilot-new-model");
    check((await models.count()) === 5, "5 new models expected");
    const joined = (await Promise.all([0, 1, 2, 3, 4].map((i) => text(models.nth(i))))).join(" | ");
    for (const want of [/agent-a\/small LOW estimated/i, /agent-a\/mid MEDIUM unmeasured/i, /agent-a\/big HIGH measured/i, /agent-a\/huge MAX measured/i, /EXTRA set by you/i]) check(want.test(joined), "new model rows missing " + want + ": " + joined);
    const w = id("autopilot-waiting-item");
    check((await w.count()) === 3, "3 waiting items expected");
    const wt = await Promise.all([0, 1, 2].map((i) => text(w.nth(i))));
    check(/sign in.*Codex CLI needs you to sign in/i.test(wt[0]) && /consent.*desktop consent is off/i.test(wt[1]) && /source.*lmarena has failed 3 times/i.test(wt[2]), "waiting rows: " + wt.join(" | "));
    await id("routing-tab-live").click();
    check(/checked this computer at .*1 step failed, 3 waiting for you/.test(await text(id("autopilot-line"))), "live line (full): " + (await text(id("autopilot-line"))));
    await openTab();

    // consent toggle sends PUT {desktop: true} to the real server
    await page.setViewportSize({ width: 1280, height: 860 });
    await id("autopilot-consent-toggle").check();
    await page.waitForFunction(() => true);
    await page.waitForTimeout(500);
    check(puts.length >= 1 && puts[0].method === "PUT" && JSON.parse(puts[0].body).desktop === true, "consent PUT not sent as {desktop:true}: " + JSON.stringify(puts));

    // Run now sends POST
    await id("autopilot-run").click();
    await page.waitForTimeout(500);
    check(posts.length === 1 && posts[0] === "POST", "Run now did not POST /api/autopilot/run: " + posts.join(","));

    // desktop width: overflow, axe, screenshot
    check((await overflowing()).length === 0, "overflows at drawer width: " + (await overflowing()).join("; "));
    await id("autopilot-tab").screenshot({ path: path.join(shots, "autopilot-desktop.png") });
    await page.evaluate(axeSource);
    const violations = await page.evaluate(async () => {
      const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
    });
    if (violations.length > 0) console.log("axe:\n  " + violations.join("\n  "));
    check(violations.length === 0, "accessibility problems, listed above");

    // quiet: nothing new, nothing waiting
    await reload("quiet");
    await openTab();
    check((await id("autopilot-consent-toggle").isChecked()) === true, "consent toggle should reflect the server");
    check(/Nothing new: the same apps and models/.test(await text(id("autopilot-new"))), "quiet 'new' text");
    check(/Nothing is waiting for you/.test(await text(id("autopilot-waiting"))), "quiet 'waiting' text");
    await id("routing-tab-live").click();
    check(/all good/.test(await text(id("autopilot-line"))), "live line (quiet)");
    await openTab();

    // unscheduled server
    await reload("unscheduled");
    await openTab();
    check(/No automatic runs on this server/.test(await text(id("autopilot-times"))), "unscheduled text: " + (await text(id("autopilot-times"))));

    // 390 px, full state
    await reload("full");
    await openTab();
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(400);
    check((await overflowing()).length === 0, "overflows at 390px: " + (await overflowing()).join("; "));
    await id("autopilot-tab").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "autopilot-390.png") });
    await page.evaluate(axeSource);
    const v2 = await page.evaluate(async () => {
      const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
    });
    check(v2.length === 0, "accessibility problems at 390 px: " + v2.join("; "));

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("screenshots in " + shots);
    console.log("E2E autopilot PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E autopilot FAIL: " + (error instanceof Error ? error.message : String(error)));
    await page.screenshot({ path: path.join(shots, "failure.png") }).catch(() => undefined);
    console.error("  screenshot " + path.join(shots, "failure.png"));
  } finally {
    await browser.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

main();
