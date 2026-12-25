#!/usr/bin/env node
/**
 * Browser test of the apps the harness may use: on the real UI and server, a saved scan with stand-in apps, and no real app connected.
 * The question that comes by itself, one switch, all switches, closing it, the way back from the model list and Settings, a phone's
 * width, axe, and no page errors. Needs `npm run build`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";
import { startScan } from "../../../server/dist/routes/router.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf-8");
const PORT = 47993;
let assertions = 0;
const check = (ok, message) => { assertions += 1; if (!ok) throw new Error(message); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-apps-"));
const home = path.join(root, "home");
const workspace = path.join(root, "project");
fs.mkdirSync(path.join(home, ".harness"), { recursive: true });
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(home, ".harness", "settings.json"), JSON.stringify({ setup: { done: true }, router: { appsAsk: true, blockedModels: [] } }));
const agent = (id, name) => ({ id, name, path: path.join(root, id + ".exe"), acp: false, ready: true });
fs.writeFileSync(path.join(home, "scan-cache.json"), JSON.stringify({ at: Date.now(), apps: [], agents: [agent("claude-code", "Claude Code"), agent("opencode", "OpenCode")] }));

const registry = testRegistry();
registry.register(new MockProvider({ scripts: [] }));
const vault = new Vault({ dataDir: home, keyring: new MemorySecretStore() });
await vault.write("provider:mock", "test-key");
const { app, ctx } = buildApp({
  workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home, dbPath: path.join(home, "h.db"), vault, registry, uiDir: path.resolve(here, "..", "..", "dist"), log: () => undefined,
  catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
});
// No program on this computer is started or typed into.
const connected = [];
ctx.connections.connect = async (a) => { connected.push(a.id); return null; };
const s = ctx.routerSettings;
const windows = [["claude", "Claude Desktop"], ["chatgpt", "ChatGPT"]];
const realView = ctx.desktop.view.bind(ctx.desktop);
ctx.desktop.view = () => realView().filter((a) => windows.some(([id]) => id === a.id)).map((a) => ({ ...a, installed: true, running: a.id === "claude" }));
await startScan(ctx);
await app.listen({ host: "127.0.0.1", port: PORT });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.setDefaultTimeout(15_000);
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
const T = (id) => page.locator('[data-testid="' + id + '"]');
const isOn = async (key) => (await T("app-use-switch-" + key).getAttribute("aria-checked")) === "true";
const until = (key, on) => page.waitForFunction(([k, v]) => document.querySelector('[data-testid="app-use-switch-' + k + '"]')?.getAttribute("aria-checked") === v, [key, String(on)]);
const axe = async () => {
  await page.waitForTimeout(400);
  await page.evaluate(axeSource);
  const bad = await page.evaluate(async () => (await globalThis.axe.run('[data-testid="app-use-dialog"]')).violations.map((v) => v.id + ": " + v.nodes[0]?.html));
  check(bad.length === 0, "axe: " + bad.join("\n"));
};
let failed = false;
try {
  await page.goto("http://127.0.0.1:" + PORT);
  await T("app-use-dialog").waitFor();
  const keys = ["cli-claude-code", "cli-opencode", "window-claude", "window-chatgpt"];
  for (const k of keys) check((await isOn(k)) === false, k + " starts off");
  check((await T("app-use-window-claude").innerText()).includes("normal chat only"), "says what using the Claude app means");
  await axe();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  // One yes is one app; it stays in the list and can be taken back.
  await T("app-use-switch-cli-claude-code").click();
  await until("cli-claude-code", true);
  check(connected.join() === "claude-code", "only that one is connected: " + connected);
  check(s.mayUse("cli", "claude-code") && !s.mayUse("window", "claude") && !s.mayUse("cli", "opencode"), "only that one may be used");
  await T("app-use-switch-cli-claude-code").click();
  await until("cli-claude-code", false);
  check(!s.mayUse("cli", "claude-code"), "and off again");
  await T("app-use-switch-window-claude").click();
  await until("window-claude", true);
  await T("app-use-done").click();
  await T("app-use-dialog").waitFor({ state: "detached" });
  check(s.useChoice("cli", "opencode") === false, "the ones not answered for stay off");

  // Not asked again; the model list leads back.
  await page.reload();
  await T("composer-input").waitFor();
  await page.waitForTimeout(700);
  check((await T("app-use-dialog").count()) === 0, "not asked a second time");
  await page.keyboard.press("Control+m");
  await T("router-choose-apps").click();
  await T("app-use-dialog").waitFor();
  check(await isOn("window-claude"), "the answer is kept");
  await T("app-use-all").click();
  for (const k of keys) await until(k, true);
  check(s.mayUse("cli", "claude-code") && s.mayUse("cli", "opencode") && s.mayUse("window", "chatgpt"), "all at once");
  await page.setViewportSize({ width: 390, height: 780 });
  check(await page.evaluate(() => { const d = document.querySelector('[data-testid="app-use-dialog"]'); return d.scrollWidth <= d.clientWidth; }), "fits a phone");
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.keyboard.press("Escape");
  await T("app-use-dialog").waitFor({ state: "detached" });
  check(pageErrors.length === 0, "page errors: " + pageErrors.join("; "));
  console.log("apps: " + assertions + " checks passed");
} catch (e) {
  failed = true;
  console.error("FAILED: " + (e.stack ?? e));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + ".failed.png" }).catch(() => undefined);
} finally {
  await browser.close();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
