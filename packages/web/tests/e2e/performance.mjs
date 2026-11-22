#!/usr/bin/env node
/**
 * Browser test of Settings → Routing → Performance and the quota panel on the Live tab, on the built UI served by the real
 * server. Only GET /api/performance is intercepted: the answer is built from the real aggregate() of the server's own module
 * fed with ledger-shaped rows, plus quota entries for three apps (minutes left, window used up, resting after a quota error),
 * spend limits and a brain object. Checks the text of every state, sideways overflow at the drawer width and at 390 px,
 * takes a screenshot of each state, and runs axe on the drawer. Needs `npm run build` first.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const { aggregate } = await import(pathToFileURL(path.resolve(here, "..", "..", "..", "server", "dist", "performance", "aggregate.js")).href);
const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf-8");
const PORT = 47993;
const TIMEOUT = 15_000;
const shots = path.join(os.tmpdir(), "vel-e2e-performance-shots");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

/** The response of the real route, with the aggregate computed by the real module. */
function perfResponse() {
  const now = Date.now();
  const H = 3_600_000;
  const rows = [];
  const add = (app, model, result, durationMs, ago, errorClass) => rows.push({ at: now - ago, app, model, result, durationMs, ...(errorClass ? { errorClass } : {}) });
  for (let i = 0; i < 9; i++) add("alpha-agent", "model-with-a-rather-long-identifier-v2", "pass", 700 + i * 250, i * 2 * H + 60_000);
  add("alpha-agent", "small", "fail", 12_000, 5 * H, "timeout");
  add("beta-agent", "beta-1", "pass", 2100, 30 * H);
  add("beta-agent", "beta-1", "fail", 0, 31 * H, "quota");
  add("gamma-agent", "gamma-1", "fail", 400, 3 * 24 * H, "quota");
  add("gamma-agent", "gamma-1", "pass", 3200, 10 * 24 * H);
  const agg = aggregate(rows, now);
  return {
    ...agg,
    generatedAt: now,
    brain: {
      enabled: true, useBrain: true, decisions: 12, fallbacks: 3, fallbackRate: 3 / 15,
      lastDecision: { at: now - 90_000, latencyMs: 1840, intent: "implement", level: "medium", decision: "route" },
      warmUp: { state: "ok", at: now - 3_600_000, latencyMs: 14_200 },
      latencyHistory: "not kept",
    },
    quota: {
      apps: [
        { appId: "alpha-agent", name: "Alpha Agent", window: { minutes: 120, kind: "resets-at-local-midnight", confidence: "assumed", phase: "open", minutesLeft: 42, usedUp: false, startedAt: now - 78 * 60_000, expiresAt: now + 42 * 60_000, reopensAt: now + 9 * H }, rest: null },
        { appId: "beta-agent", name: "Beta Agent", window: { minutes: 60, kind: "resets-at-local-midnight", confidence: "assumed", phase: "exhausted", minutesLeft: 0, usedUp: true, startedAt: now - 2 * H, expiresAt: now - H, reopensAt: now + 5 * H }, rest: null },
        { appId: "gamma-agent", name: "Gamma Agent With A Long Name", window: null, rest: { key: "gamma-agent/*", reason: "quota error: usage limit reached for this account", until: now + 95 * 60_000 } },
      ],
      otherRests: [{ key: "openrouter/some-vendor/some-extremely-long-model-name:free", reason: "rate limited by the provider", until: now + 12 * 60_000 }],
      limits: { allowPaid: false, localOnly: false, maxTokensPerTask: 50_000, maxTokensPerDay: 200_000 },
      today: { tokens: 45_123, unknownCalls: 2 },
    },
  };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-performance-"));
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
  page.setDefaultTimeout(TIMEOUT);
  const body = JSON.stringify(perfResponse());
  let intercepted = 0;
  await page.route("**/api/performance", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    intercepted += 1;
    return route.fulfill({ status: 200, contentType: "application/json", body });
  });
  const id = (name) => page.locator('[data-testid="' + name + '"]');
  const text = async (name) => (await id(name).innerText()).replace(/\s+/g, " ");
  let failed = false;

  /** Anything inside the drawer that sticks out sideways past its own box or the drawer's. */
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
      const page = document.documentElement.scrollWidth - window.innerWidth;
      if (page > 0) bad.push("page scrolls sideways by " + page);
      return bad.slice(0, 6);
    });

  try {
    await page.goto("http://127.0.0.1:" + PORT + "/");
    await id("app-shell").waitFor();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await id("settings-drawer").waitFor();
    await id("settings-tab-router").click();

    // ---- Live tab: the quota panel on top ----
    await id("quota-panel").waitFor();
    const quota = async () => {
      const q = await text("quota-panel");
      check(/Paid models: off/.test(q), "paid models state missing: " + q);
      check(/Per task: 50,000 tokens/.test(q), "per-task limit missing: " + q);
      check(/Today: 45,123 reported tokens of 200,000/.test(q), "today's spend vs the daily limit missing: " + q);
      check(/2 call\(s\) reported none/.test(q), "unknown-token calls missing: " + q);
      const alpha = await text("quota-app-alpha-agent");
      check(/Alpha Agent/.test(alpha) && /42 min left/i.test(alpha) && /of 120 min/.test(alpha) && /renews/.test(alpha), "minutes-left row wrong: " + alpha);
      const beta = await text("quota-app-beta-agent");
      check(/Beta Agent/.test(beta) && /used up/i.test(beta) && /renews .* \(in 5 h 0 min\)/.test(beta), "used-up row wrong: " + beta);
      const gamma = await text("quota-app-gamma-agent");
      check(/Gamma Agent/.test(gamma) && /no daily window set/.test(gamma), "windowless row wrong: " + gamma);
      const rest = await text("quota-rest-gamma-agent");
      check(/resting: quota error: usage limit reached/.test(rest) && /back .* \(in 1 h 3[45] min\)/.test(rest), "resting row wrong: " + rest);
      const other = await text("quota-other-rests");
      check(/some-extremely-long-model-name:free/.test(other) && /rate limited by the provider/.test(other), "other rests wrong: " + other);
    };
    await quota();
    check((await overflowing()).length === 0, "Live tab overflows at the drawer width: " + (await overflowing()).join("; "));
    await id("quota-panel").screenshot({ path: path.join(shots, "live-quota-desktop.png") });

    // ---- Performance tab ----
    await id("routing-tab-performance").click();
    await id("routing-performance").waitFor();
    await id("perf-tile-calls").waitFor();
    const real = JSON.parse(body);
    check((await text("perf-tile-calls")).includes("Attempts recorded " + real.total), "attempt count tile wrong: " + (await text("perf-tile-calls")));
    check(/Accepted \d+%/.test(await text("perf-tile-success")), "success tile wrong");
    check(/Median latency/.test(await text("perf-tile-latency")) && !/n\/a/.test(await text("perf-tile-latency")), "latency tile wrong");
    check(/n\/a/.test(await text("perf-tile-tps")) && /does not record tokens/.test(await text("perf-tile-tps")), "tokens per second must say it is not recorded");
    const rows = await id("perf-app-row").count();
    check(rows === 3, "expected 3 app rows, got " + rows);
    check(/alpha-agent 10 calls 90%/.test(await text("perf-apps")), "alpha row wrong: " + (await text("perf-apps")));
    await id("perf-app-row").first().locator("button").click();
    check(/model-with-a-rather-long-identifier-v2/.test(await text("perf-apps")), "model rows did not expand");
    check(/timeout 1/i.test(await text("perf-errors")) && /quota 2/i.test(await text("perf-errors")), "error classes wrong: " + (await text("perf-errors")));
    check((await id("perf-chart-hourly").locator("svg[role=img]").count()) === 1 && (await id("perf-chart-daily").locator("svg[role=img]").count()) === 1, "charts missing");
    check((await id("perf-chart-hourly").locator("rect").count()) === 48 && (await id("perf-chart-daily").locator("rect").count()) === 30, "chart bucket count wrong");
    const brain = await text("perf-brain");
    check(/Decisions 12/.test(brain) && /Fallbacks to rules 3 20% of brain calls/.test(brain), "brain counters wrong: " + brain);
    check(/Last decision 1\.8 s implement, medium/.test(brain) && /Warm-up ok 14 s/.test(brain), "brain latency/warm-up wrong: " + brain);
    await quota.call(null).catch(() => undefined);
    const qp = await text("quota-panel");
    check(/42 min left/i.test(qp) && /used up/i.test(qp) && /resting: quota error/.test(qp), "quota panel inside Performance wrong");
    check(intercepted > 0, "the intercepted route was never used");
    check((await overflowing()).length === 0, "Performance tab overflows at the drawer width: " + (await overflowing()).join("; "));
    await id("routing-performance").screenshot({ path: path.join(shots, "performance-desktop.png") });

    // ---- axe on the drawer, Performance and Live ----
    await page.evaluate(axeSource);
    const problems = [];
    for (const name of ["performance", "live"]) {
      await id("routing-tab-" + name).click();
      await page.waitForTimeout(300);
      const result = await page.evaluate(async () => {
        const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
        return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
      });
      problems.push(...result.map((p) => name + " " + p));
    }
    if (problems.length > 0) console.log("axe:\n  " + problems.join("\n  "));
    check(problems.length === 0, "accessibility problems, listed above");

    // ---- 390 px ----
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(400);
    await id("routing-tab-live").click();
    await id("quota-panel").waitFor();
    check((await overflowing()).length === 0, "Live tab overflows at 390px: " + (await overflowing()).join("; "));
    await page.screenshot({ path: path.join(shots, "live-quota-390.png") });
    await id("routing-tab-performance").click();
    await id("perf-brain").waitFor();
    check((await overflowing()).length === 0, "Performance tab overflows at 390px: " + (await overflowing()).join("; "));
    await page.screenshot({ path: path.join(shots, "performance-390.png"), fullPage: false });
    await id("perf-brain").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "performance-390-brain.png") });

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("screenshots in " + shots);
    console.log("E2E performance PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E performance FAIL: " + (error instanceof Error ? error.message : String(error)));
    await page.screenshot({ path: path.join(shots, "failure.png") }).catch(() => undefined);
    console.error("  screenshot " + path.join(shots, "failure.png"));
    if (pageErrors.length > 0) console.error("  page errors: " + pageErrors.join(" | "));
  } finally {
    await browser.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

main();
