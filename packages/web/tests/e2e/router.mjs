#!/usr/bin/env node
/**
 * Browser test of Settings -> Routing (the tabbed screen: Live, Autopilot, Apps, Models, Inventory, Brain, Tasks, Outcomes,
 * Performance, Benchmarks). Same intent as the first version of this file (the router screen opens, every part of it renders
 * and the page stays error-free), pointed at the current data-testid hooks in src/components/routing/*.
 *
 * The previous version drove a screen that no longer exists (enable toggle, "simulate a credit drain" buttons, role cards,
 * DuckDuckGo benchmark links). It is kept at D:\recovery\stale\router.mjs.pre-routing-tabs. A drain/hand-over mid-task is covered
 * at server level by the router and session tests, which have no UI button to click any more.
 *
 * Needs `npm run build -w @harness-studio/web` first. Class: local UI, mock provider, no internet.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const PORT = 47989;
const TABS = ["live", "autopilot", "apps", "models", "rules", "inventory", "brain", "tasks", "outcomes", "performance", "benchmarks"];
let assertions = 0;
const check = (condition, message) => {
  assertions += 1;
  if (!condition) throw new Error(message);
};

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-router-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const registry = testRegistry();
  registry.register(new MockProvider({ scripts: [[{ type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]] }));
  const vault = new Vault({ dataDir: home, keyring: new MemorySecretStore() });
  await vault.write("provider:mock", "test-key");
  const { app } = buildApp({
    workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home,
    dbPath: path.join(home, "h.db"), vault, registry, uiDir, log: () => undefined,
    catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
  });
  await app.listen({ host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const T = (id) => page.locator('[data-testid="' + id + '"]');
  let failed = false;
  // Routing opens once a brain key was tested, which needs the network: only that answer is stood in for.
  await page.route("**/api/router", async (route) => {
    const res = await route.fetch();
    if (!(res.headers()["content-type"] ?? "").includes("json")) return route.fulfill({ response: res });
    return route.fulfill({ response: res, json: { ...(await res.json()), brainProvider: "groq", brainLocked: false } });
  });
  try {
    await page.goto("http://127.0.0.1:" + PORT);
    await T("composer-input").waitFor();

    await page.keyboard.press("Control+,");
    await T("settings-tab-router").click();
    await T("routing-section").waitFor();
    for (const id of TABS) check((await T("routing-tab-" + id).count()) === 1, "the " + id + " tab should exist");

    for (const id of TABS) {
      await T("routing-tab-" + id).click();
      check((await T("routing-tab-" + id).getAttribute("aria-selected")) === "true", "the " + id + " tab should be selected after a click");
      await page.waitForTimeout(150); // let its first request settle
      check(pageErrors.length === 0, "page errors after opening " + id + ": " + pageErrors.join(" | "));
    }

    // Tabs with a stable hook of their own render it.
    for (const [tab, hook] of [["autopilot", "autopilot-tab"], ["brain", "routing-brain"], ["tasks", "routing-tasks"], ["outcomes", "routing-outcomes"], ["performance", "routing-performance"]]) {
      await T("routing-tab-" + tab).click();
      await T(hook).first().waitFor({ timeout: 10_000 }).catch(() => {
        throw new Error("the " + tab + " tab did not show " + hook);
      });
      assertions += 1;
    }

    // The never-use list: a word is added and taken away again, and the server keeps it.
    await T("routing-tab-rules").click();
    await T("rules-block-word").fill("Example-Model");
    await T("rules-block-add").click();
    await T("rules-unblock-example-model").waitFor();
    const blocked = async () => (await app.inject({ method: "GET", url: "/api/router" })).json().blockedModels;
    check((await blocked()).includes("example-model"), "the word is saved");
    await T("rules-unblock-example-model").click();
    await T("rules-unblock-example-model").waitFor({ state: "detached" });
    check(!(await blocked()).includes("example-model"), "and removed again");

    // The navbar pill appears only when a route exists; closing settings must leave the composer usable.
    await T("settings-close").click();
    await T("composer-input").waitFor();
    check(pageErrors.length === 0, "page errors: " + pageErrors.join(" | "));
    console.log("E2E router PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E router FAIL: " + (error instanceof Error ? error.message : String(error)));
    const shot = path.join(os.tmpdir(), "vel-e2e-router-failure.png");
    await page.screenshot({ path: shot }).catch(() => undefined);
    console.error("  screenshot " + shot);
  } finally {
    await browser.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

void main();
