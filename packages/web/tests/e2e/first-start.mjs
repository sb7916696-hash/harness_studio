#!/usr/bin/env node
/**
 * Browser test of the first start: the permissions page and the API key step, on the built UI served by the real server.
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
const PORT = 47986;
let assertions = 0;
const check = (condition, message) => {
  assertions += 1;
  if (!condition) throw new Error(message);
};

process.env.HARNESS_ASK_FIRST = "1";

// The server runs in this process: Groq is stood in for, everything else goes through.
const GROQ_KEY = "gsk_e2e0123456789";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (!String(input).startsWith("https://api.groq.com/")) return realFetch(input, init);
  const known = new Headers(init?.headers).get("authorization") === "Bearer " + GROQ_KEY;
  return new Response(JSON.stringify(known ? { data: [{ id: "llama-8b" }] } : {}), { status: known ? 200 : 401 });
};

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-first-start-"));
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
  try {
    await page.goto("http://127.0.0.1:" + PORT);
    await T("setup-dialog").waitFor();
    const view = async () => (await app.inject({ method: "GET", url: "/api/setup" })).json();
    const on = async (id) => (await T("setup-" + id).getAttribute("aria-checked")) === "true";
    const ALL = ["findApps", "connectApps", "desktopApps", "screenControl"];

    // Nothing is allowed beforehand, and Escape does not get past the question.
    for (const id of ALL) check(!(await on(id)), id + " starts off");
    check((await view()).pending === true, "nothing is answered yet");
    await page.keyboard.press("Escape");
    check(await T("setup-dialog").isVisible(), "the first start has to be answered");

    // Connecting and driving apps need the looking for them.
    check(await T("setup-connectApps").isDisabled(), "nothing to connect without looking");
    await T("setup-findApps").click();
    await T("setup-connectApps").click();
    check(await on("connectApps"), "now it can be allowed");
    await T("setup-findApps").click();
    check(!(await on("connectApps")), "and goes off with it");
    await T("setup-findApps").click();
    await T("setup-save").click();

    // The key can wait: the router stays locked, and says so.
    await T("setup-key-now").waitFor();
    check(JSON.stringify((await view()).choices) === JSON.stringify({ findApps: true, connectApps: false, desktopApps: false, screenControl: false }), "exactly what was chosen is saved");
    await T("setup-key-now").click();
    await T("router-key-input").waitFor();

    // A refused key names the provider; a key of unknown shape asks for it. Neither unlocks anything.
    const result = async (key, expected) => {
      await T("router-key-input").fill(key);
      await T("router-key-test").click();
      await T("router-key-test-result").filter({ hasText: expected }).waitFor();
      assertions += 1;
    };
    await result("gsk_wrong0123456789", "Groq refused the key (HTTP 401)");
    await result("abcdef0123456789", "Choose the provider in the list");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="router-key-provider"] option').length > 40);
    await T("router-key-provider").selectOption("groq");
    await result("abcdef0123456789", "Groq refused the key (HTTP 401)");
    await T("router-key-provider").selectOption("");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await result(GROQ_KEY, "Key works with Groq");
    await T("setup-key-later").click();
    await T("setup-dialog").waitFor({ state: "detached" });
    await T("router-lock-float").waitFor();

    // It is asked once, and Settings > General opens it again.
    await page.reload();
    await T("composer-input").waitFor();
    await page.waitForTimeout(400);
    check((await T("setup-dialog").count()) === 0, "not asked a second time");
    await page.keyboard.press("Control+,");
    await T("settings-tab-appearance").click();
    await T("permissions-open").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="setup-findApps"]')?.getAttribute("aria-checked") === "true");
    await T("setup-screenControl").click();
    await T("setup-save").click();
    await T("setup-dialog").waitFor({ state: "detached" });
    check((await view()).choices.screenControl === true, "a later change is saved");

    // The key given later: this new installation had no Groq in its settings, and routing unlocks.
    await page.keyboard.press("Escape");
    await T("router-lock-float").click();
    await T("router-key-input").fill(GROQ_KEY);
    await T("router-key-save").click();
    await T("router-lock-float").waitFor({ state: "detached" });
    const router = (await app.inject({ method: "GET", url: "/api/router" })).json();
    check(router.brainProvider === "groq" && router.brainLocked === false, "the key unlocks routing");
    check(pageErrors.length === 0, "page errors: " + pageErrors.join(" | "));
    console.log("E2E first start PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E first start FAIL: " + (error instanceof Error ? error.message : String(error)));
    const shot = path.join(os.tmpdir(), "vel-e2e-first-start-failure.png");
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
