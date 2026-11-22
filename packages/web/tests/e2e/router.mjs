#!/usr/bin/env node
/**
 * Browser test of Settings → Universal Router and the navbar pill: turning it on, a
 * simulated credit drain mid-task handing over to the next model, the scan, and the
 * DuckDuckGo links. Needs `npm run build` first.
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
let assertions = 0;
const check = (condition, message) => {
  assertions += 1;
  if (!condition) throw new Error(message);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-router-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const registry = testRegistry();
  const pause = 'node -e "setTimeout(()=>{},3000)"';
  registry.register(new MockProvider({
    scripts: [
      [{ type: "tool", name: "Bash", input: { command: pause } }, { type: "finish", reason: "tool_use" }],
      [{ type: "text", chunks: ["Finished on the fallback."] }, { type: "finish", reason: "stop" }],
    ],
  }));
  const vault = new Vault({ dataDir: home, keyring: new MemorySecretStore() });
  await vault.write("provider:mock", "test-key");
  const { app } = buildApp({
    workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home,
    dbPath: path.join(home, "h.db"), vault, registry, uiDir, log: () => undefined,
    catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
  });
  await app.listen({ host: "127.0.0.1", port: PORT });
  await app.inject({
    method: "PUT", url: "/api/router", payload: {
      targets: [
        { id: "argon", label: "Gemini Argon", providerId: "mock", modelId: "mock-scripted" },
        { id: "claude", label: "Claude Desktop", providerId: "mock", modelId: "mock-claude" },
        { id: "antigravity", label: "Antigravity IDE 2.0", providerId: "mock", modelId: "mock-antigravity" },
        { id: "chatgpt", label: "ChatGPT Desktop", providerId: "openai", modelId: "gpt-x" },
      ],
      queues: { brain: ["argon", "claude", "antigravity"], executor: ["claude", "antigravity", "chatgpt"], coding: ["antigravity", "claude", "chatgpt"], assistant: ["chatgpt", "antigravity", "claude"] },
    },
  });
  const created = await app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: workspace, title: "Router", providerId: "mock", modelId: "mock-scripted", mode: "bypass" } });
  const sessionId = created.json().id;

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const T = (id) => page.locator('[data-testid="' + id + '"]');
  let failed = false;
  try {
    await page.goto("http://127.0.0.1:" + PORT);
    await T("composer-input").waitFor();
    check((await T("route-pill").count()) === 0, "the pill should stay hidden while the router is off");

    await page.keyboard.press("Control+,");
    await T("settings-tab-router").click();
    await T("router-section").waitFor();
    await T("router-enabled").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="router-enabled"]')?.getAttribute("aria-pressed") === "true");
    check((await T("router-target-chatgpt").innerText()).includes("not set up"), "a model with no key should say so");
    check((await T("router-role-assistant").innerText()).includes("Antigravity"), "the Assistant should skip a model with no key");
    const bench = await T("router-target-claude").locator("a").getAttribute("href");
    check(bench.startsWith("https://duckduckgo.com/?q=mock-claude"), "the benchmark link should search DuckDuckGo");

    // Scan
    await T("router-scan-button").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="router-scan-button"]')?.textContent === "Scan system", null, { timeout: 40_000 });
    check((await T("router-scan").innerText()).includes("Done"), "the scan should finish");

    await T("settings-close").click();
    await T("route-pill").waitFor();
    check((await T("route-pill").innerText()).includes("Brain: Gemini Argon"), "the pill should show the Brain");

    // A drain in the middle of a task.
    await T("composer-input").fill("do the task");
    await T("composer-input").press("Enter");
    await page.locator('[data-testid="tool-card"][data-hs-tool="Bash"]').first().waitFor();
    await page.keyboard.press("Control+,");
    await T("settings-tab-router").click();
    await T("router-simulate-argon").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="router-target-argon"]')?.textContent?.includes("limit (simulated)"));
    check((await T("router-role-brain").innerText()).includes("active, fallback"), "Claude should be the active Brain, as a fallback");
    await T("settings-close").click();
    for (let i = 0; i < 200; i++) {
      const d = (await app.inject({ method: "GET", url: "/api/sessions/" + sessionId })).json();
      if (!d.busy && JSON.stringify(d.messages).includes("Finished on the fallback.")) break;
      await wait(100);
    }
    const detail = (await app.inject({ method: "GET", url: "/api/sessions/" + sessionId })).json();
    check(detail.modelId === "mock-claude", "the session should have moved to the fallback model, not " + detail.modelId);
    await page.getByText("Carrying on with Claude Desktop").first().waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="route-pill"]')?.textContent?.includes("[Fallback P2]"));
    check((await T("route-pill").innerText()).includes("Coding: Antigravity IDE 2.0"), "Coding should stay with Antigravity");
    await T("route-pill").click();
    check((await T("route-row-argon").innerText()).includes("DRAINED"), "the drained model should say so");
    check((await T("route-row-claude").innerText()).includes("BRAIN P2"), "Claude should be Brain at rank 2");
    await page.keyboard.press("Escape");
    // High demand on another model: flagged with a countdown, then cleared by hand.
    await page.keyboard.press("Control+,");
    await T("settings-tab-router").click();
    await T("router-demand-ag").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="router-sub-ag"]')?.textContent?.toLowerCase().includes("high demand (simulated), back in"));
    check((await text("router-role-reviewer")).includes("reviewer"), "the Reviewer role should be listed");
    await T("router-clear-ag").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="router-sub-ag"]')?.textContent?.toLowerCase().includes("ready"));
    await T("settings-close").click();
    // The prompt bar's thinking level is saved for every model.
    await T("thinking-picker").selectOption("high");
    for (let i = 0; i < 50 && (await app.inject({ method: "GET", url: "/api/router" })).json().thinking !== "high"; i++) await wait(100);
    check((await app.inject({ method: "GET", url: "/api/router" })).json().thinking === "high", "the thinking level should be saved");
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
