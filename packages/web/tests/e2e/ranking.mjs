#!/usr/bin/env node
/**
 * Browser test of "Why this order" on Settings → Routing → Live, on the built UI served by the real server. Only GET /api/router/ranking
 * is intercepted, with answers shaped exactly like the real route's (router/ranking.ts RankedCandidate with its `explain` object):
 * every level (LOW to EXTRA), every basis (measured, estimated, set by you), a window with minutes left, a used-up window, a model
 * resting after a quota error, reliability, cost classes, reasons, and the left-out sentence. Checks that each difficulty asks the
 * route for itself, that every state renders its text, no sideways overflow at the drawer width and at 390 px, and axe. Needs `npm run build`.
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
const PORT = 47994;
const shots = path.join(os.tmpdir(), "vel-e2e-ranking-shots");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

const now = Date.now();
const cand = (rank, key, label, level, basis, fit, extra = {}) => ({
  rank, key, label, kind: "cli-agent", score: 100 - rank * 7, tier: "balanced", level, why: label + " fits",
  explain: {
    level, levelBasis: basis, ...(basis === "benchmark" ? { levelScore: 85.7, levelSources: ["epoch-eci", "aider"] } : {}),
    fit, windowMin: null, rest: null, reliability: null, cost: "login", reasons: ["level " + level.toUpperCase() + " (" + basis + ")", "fit " + fit], ...extra,
  },
});

const ANSWERS = {
  easy: {
    level: "easy",
    candidates: [
      cand(1, "opencode/free-fast", "OpenCode · a-small-free-model-with-a-very-long-identifier-v3", "low", "estimate", 30, { cost: "free", windowMin: 42, reliability: 0.83 }),
      cand(2, "codex/mid", "Codex · mid", "medium", "benchmark", 15, { reliability: 0.6 }),
      cand(3, "claude-code/sonnet", "Claude Code · sonnet", "max", "override", -5, { cost: "paid" }),
      cand(4, "gemini-cli/pro", "Gemini CLI · pro", "high", "benchmark", 0, { windowMin: 0 }),
      cand(5, "qwen-code/coder", "Qwen Code · coder", "medium", "estimate", 15, { rest: { until: now + 95 * 60_000, reason: "quota error: usage limit reached", state: "QUOTA_EXHAUSTED" } }),
    ],
    leftOut: "needs login (2): goose, hermes; no headless way in (1): cline",
  },
  medium: { level: "medium", candidates: [cand(1, "codex/mid", "Codex · mid", "medium", "benchmark", 30), cand(2, "claude-code/sonnet", "Claude Code · sonnet", "high", "benchmark", 22)], leftOut: "" },
  hard: { level: "hard", candidates: [cand(1, "gpt/top", "GPT · top", "extra", "benchmark", 38, { cost: "paid" })], leftOut: "" },
};

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-ranking-"));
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
  const asked = [];
  await page.route("**/api/router/ranking**", (route) => {
    const level = new URL(route.request().url()).searchParams.get("level");
    asked.push(level);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ANSWERS[level] ?? { error: "bad level" }) });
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
    await id("ranking-panel").waitFor();
    await id("ranking-row").first().waitFor();

    // medium is the default view
    check((await id("ranking-row").count()) === 2, "medium should list 2 candidates");
    check(asked.includes("medium"), "the route was not asked for medium: " + asked.join(","));

    // easy: all states
    await id("ranking-easy").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ranking-row"]').length === 5);
    check(asked.includes("easy"), "the route was not asked for easy");
    const rows = id("ranking-row");
    const r1 = await text(rows.nth(0));
    check(/1 .*OpenCode · a-small-free-model/.test(r1) && /LOW/.test(r1) && /estimated/.test(r1) && /fit \+30/.test(r1) && /free/.test(r1) && /42 min left/.test(r1) && /83% reliable/.test(r1), "estimated LOW row wrong: " + r1);
    const r2 = await text(rows.nth(1));
    check(/MEDIUM/.test(r2) && /measured/.test(r2) && /fit \+15/.test(r2) && /60% reliable/.test(r2), "measured row wrong: " + r2);
    check(/score 85\.7 from epoch-eci, aider/.test((await rows.nth(1).locator('span[title^="score"]').first().getAttribute("title")) ?? ""), "measured basis must name its sources in its title");
    const r3 = await text(rows.nth(2));
    check(/MAX/.test(r3) && /set by you/.test(r3) && /fit -5/.test(r3) && /paid/.test(r3), "override row wrong: " + r3);
    const r4 = await text(rows.nth(3));
    check(/HIGH/.test(r4) && /window used up/.test(r4) && /fit 0/.test(r4), "used-up row wrong: " + r4);
    const r5 = await text(rows.nth(4));
    check(/resting: quota error: usage limit reached/.test(r5) && /back /.test(r5), "resting row wrong: " + r5);
    check((await rows.nth(4).getAttribute("data-resting")) === "true" && (await rows.nth(0).getAttribute("data-resting")) === "false", "resting flag wrong");
    check(/Left out: needs login \(2\): goose, hermes; no headless way in \(1\): cline/.test(await text(id("ranking-left-out"))), "left-out sentence missing");
    await rows.nth(0).locator("summary").click();
    check(/level LOW \(estimate\)/.test(await text(rows.nth(0))), "reasons did not open");

    // hard
    await id("ranking-hard").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ranking-row"]').length === 1);
    check(asked.includes("hard") && /EXTRA/.test(await text(id("ranking-row").first())), "hard view wrong");
    await id("ranking-easy").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ranking-row"]').length === 5);
    check((await overflowing()).length === 0, "overflows at the drawer width: " + (await overflowing()).join("; "));
    await id("ranking-panel").screenshot({ path: path.join(shots, "ranking-desktop.png") });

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
    await id("ranking-panel").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "ranking-390.png") });

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("screenshots in " + shots);
    console.log("E2E ranking PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E ranking FAIL: " + (error instanceof Error ? error.message : String(error)));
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
