#!/usr/bin/env node
/**
 * Browser test of the workspace and status surfaces: the header keeps the network badge honest
 * ("network slow" on a slow probe, "network error" when the server cannot be reached), the Files
 * panel lists the project, opens a text file and offers "reveal in file manager", and the
 * extensions button opens a per-family flyout with its configuration file and manage/add actions.
 * Needs `npm run build`.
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
const PORT = 47994;

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-polish-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "notes.txt"), "hello from the workspace\n");
  fs.writeFileSync(path.join(workspace, "src", "index.js"), "export const one = 1;\n");

  const registry = testRegistry();
  registry.register(new MockProvider({ scripts: [] }));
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
    catalog: [],
    uiDir,
    log: () => undefined,
  });
  await app.listen({ host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const T = (id) => page.locator('[data-testid="' + id + '"]');

  await page.goto("http://127.0.0.1:" + PORT);
  await T("toggle-files").waitFor();

  // A healthy local server shows no badge: the badge is a warning, not decoration.
  check((await T("network-badge").count()) === 0, "no network badge while the server answers normally");

  // ---- Files: the project's tree, a text file in the reader, reveal offered (never clicked here). ----
  await T("toggle-files").click();
  await T("files-panel").waitFor();
  check(await T("files-panel").isVisible(), "the Files panel is visible after the header button");
  await page.locator('[data-testid="files-entry"]', { hasText: "notes.txt" }).first().waitFor();
  check(await page.locator('[data-testid="files-entry"]', { hasText: "src" }).first().isVisible(), "the folder is listed");
  check(await T("files-reveal-folder").isVisible(), "the folder can be revealed in the file manager");
  await page.locator('[data-testid="files-entry"]', { hasText: "notes.txt" }).first().click();
  await T("files-reader").waitFor();
  const text = await T("files-reader").innerText();
  check(text.includes("hello from the workspace"), "the reader shows the file's text");
  check(await T("files-reveal-file").isVisible(), "the file can be revealed in the file manager");
  await T("files-close").click();
  check((await T("files-reader").count()) === 0, "closing the file hides the reader");

  // ---- Extensions: one button, a per-family flyout with config/manage/add. ----
  await T("extensions-button").click();
  await T("extensions-menu").waitFor();
  check(await T("extensions-menu").isVisible(), "the extensions menu opens on click");
  for (const family of ["mcp", "plugins", "skills", "connectors", "hooks"]) {
    check(await T("extensions-family-" + family).isVisible(), "the " + family + " family is listed");
  }
  await T("extensions-family-skills").click();
  await T("extensions-flyout-skills").waitFor();
  check(await T("extensions-config-file").isVisible(), "the flyout offers the configuration file");
  check(await T("extensions-manage").isVisible(), "the flyout offers Manage");
  check(await T("extensions-add").isVisible(), "the flyout offers Add");
  await T("extensions-button").click();
  check((await T("extensions-menu").count()) === 0, "clicking the button again closes the menu");

  // ---- Network: a slow probe is reported, a dead one is an error. ----
  let delay = 3_000;
  await page.route("**/api/health", async (route) => {
    if (delay === 0) return route.abort();
    await new Promise((resolve) => setTimeout(resolve, delay));
    return route.continue();
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await T("network-badge").waitFor();
  check((await T("network-badge").getAttribute("data-state")) === "slow", "a slow probe is reported as slow");
  check((await T("network-badge").innerText()).trim() === "network slow", 'the slow text is "network slow"');
  delay = 0;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => document.querySelector('[data-testid="network-badge"]')?.getAttribute("data-state") === "offline");
  check((await T("network-badge").innerText()).trim() === "network error", 'the failed text is "network error"');

  check(pageErrors.length === 0, "no page errors: " + pageErrors.join(" | "));
  await browser.close();
  await app.close();
  console.log("polish: all " + assertions + " assertions passed");
}

main().catch((error) => {
  console.error("polish: FAILED:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
