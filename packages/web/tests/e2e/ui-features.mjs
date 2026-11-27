#!/usr/bin/env node
/**
 * Browser test of the chat conveniences: Up recalls earlier prompts, a long prompt is folded with "Show more", leaving Plan
 * restores the chosen mode, sessions are renamed from the rail, and the rail has no separate MCP button. Needs `npm run build`.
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
const PORT = 47993;

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}
const say = (text) => [{ type: "text", chunks: [text] }, { type: "finish", reason: "stop" }];

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-ui-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const registry = testRegistry();
  registry.register(new MockProvider({ scripts: [say("one"), say("two"), say("three")] }));
  const { app } = buildApp({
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
  const created = await app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: workspace, title: "Features", providerId: "mock", modelId: "mock-scripted", mode: "bypass" } });
  const sessionId = created.json().id;
  const detail = async () => (await app.inject({ method: "GET", url: "/api/sessions/" + sessionId })).json();

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const T = (id) => page.locator('[data-testid="' + id + '"]');
  const input = T("composer-input");
  const sendAndWait = async (text, reply) => {
    await input.fill(text);
    await input.press("Enter");
    await page.getByText(reply, { exact: true }).last().waitFor();
    await T("composer-stop").waitFor({ state: "detached" }).catch(() => undefined);
  };
  let failed = false;
  try {
    await page.goto("http://127.0.0.1:" + PORT);
    await input.waitFor();

    const long = Array.from({ length: 14 }, (_, i) => "line " + (i + 1) + " of a long request").join("\n");
    await sendAndWait("first prompt", "one");
    await sendAndWait(long, "two");

    // A long prompt is folded; a short one has no button.
    check((await T("user-show-more").count()) === 1, "only the long prompt should offer Show more");
    await T("user-show-more").click();
    check((await T("user-show-more").innerText()) === "Show less", "Show more should open the prompt");

    // Up walks back through the prompts, Down returns to the empty box.
    await input.fill("");
    await input.press("ArrowUp");
    check((await input.inputValue()) === long, "Up should recall the last prompt");
    await input.evaluate((node) => node.setSelectionRange(0, 0));
    await input.press("ArrowUp");
    check((await input.inputValue()) === "first prompt", "Up again should recall the one before");
    await input.press("ArrowDown");
    check((await input.inputValue()) === long, "Down should come forward again");
    await input.press("ArrowDown");
    check((await input.inputValue()) === "", "Down past the newest should give the empty box back");

    // Build -> Plan -> Build keeps Bypass.
    await T("agent-pill").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="agent-pill"]')?.getAttribute("data-agent") === "plan");
    for (let i = 0; i < 50 && (await detail()).mode !== "plan"; i++) await page.waitForTimeout(100);
    check((await detail()).mode === "plan", "Plan should set plan mode");
    await T("agent-pill").click();
    for (let i = 0; i < 50 && (await detail()).mode !== "bypass"; i++) await page.waitForTimeout(100);
    check((await detail()).mode === "bypass", "leaving Plan should restore Bypass, got " + (await detail()).mode);

    // Rename from the rail.
    await T("session-row").first().hover();
    await T("rail-rename").first().click();
    await T("rail-rename-input").fill("Renamed from the rail");
    await T("rail-rename-input").press("Enter");
    for (let i = 0; i < 50 && (await detail()).title !== "Renamed from the rail"; i++) await page.waitForTimeout(100);
    check((await detail()).title === "Renamed from the rail", "the session should be renamed");
    check((await T("mcp-status").count()) === 0, "the rail should have no separate MCP button");
    check(pageErrors.length === 0, "page errors: " + pageErrors.join(" | "));
    console.log("E2E ui-features PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    const shot = path.join(root, "failure.png");
    await page.screenshot({ path: shot }).catch(() => undefined);
    console.error("E2E ui-features FAIL: " + error.message + "\n  screenshot " + shot);
  } finally {
    await browser.close();
    await app.close();
  }
  process.exit(failed ? 1 : 0);
}

await main();
