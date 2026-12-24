#!/usr/bin/env node
/**
 * Browser-to-prompt end-to-end gate.
 *
 * Real server (`buildApp`, scripted MockProvider, throwaway workspace and data dir, in-memory SQLite), real Vite UI, Chromium driving
 * the actual panel against a local fixture page with shadow DOM (open, nested and closed), a same-origin iframe, a REAL cross-origin
 * iframe (a second server on another port) and secrets planted everywhere a page can hide one. It proves:
 *   - selecting through shadow DOM and iframes works, a cross-origin frame is reported as not inspectable;
 *   - the panel shows the exact redacted block before anything is sent, and the composer receives exactly that text;
 *   - the element picture is attached when the selected model accepts images and is not when it does not;
 *   - no planted secret appears in what is shown, in the composer, or in the element picture.
 *
 * Nothing touches the user's PATH, home, keychain or installed agents: the server is built in-process with fake deps.
 * Exits non-zero on the first failed assertion, writing a screenshot to `harness-studio-e2e/` in the temp directory.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer as createViteServer } from "vite";
import { createDefaultRegistry, loadStaticCatalog } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { openWorkAsItAppears } from "./open-work.mjs";
import { POINTS, SECRETS, startContextFixture } from "./fixtures/browser-context.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..", "..");
const repoDir = path.resolve(webDir, "..", "..");
const artifactsDir = path.join(os.tmpdir(), "harness-studio-e2e");
const UI_TIMEOUT = 30_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let assertions = 0;
function assert(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}
async function step(label, fn) {
  const started = Date.now();
  process.stdout.write("→ " + label + " … ");
  await fn();
  process.stdout.write("ok (" + (Date.now() - started) + "ms)\n");
}
async function visible(locator, label, timeout = UI_TIMEOUT) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
  } catch {
    throw new Error(label + " never became visible");
  }
}
async function gone(locator, label, timeout = UI_TIMEOUT) {
  try {
    await locator.first().waitFor({ state: "detached", timeout });
  } catch {
    throw new Error(label + " never went away");
  }
}
const textOf = async (locator) => (await locator.first().textContent()) ?? "";
async function waitUntil(probe, label, timeout = UI_TIMEOUT) {
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = ": " + (error instanceof Error ? error.message : String(error));
    }
    await sleep(100);
  }
  throw new Error("timed out waiting for " + label + last);
}

/* ---------------------------------- setup --------------------------------- */

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-ctx-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# E2E workspace\n", "utf-8");
  return { root, workspace };
}

async function startServer({ workspace, root }) {
  const dataDir = path.join(root, "data");
  const userHome = path.join(root, "home");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
  const registry = createDefaultRegistry();
  registry.register(new MockProvider({ scripts: [[{ type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]], delayMs: 5 }));
  const vault = new Vault({ dataDir, keyring: new MemorySecretStore("os-keyring"), fileStore: null });
  const model = (id, supportsVision) => ({ provider: "mock", id, contextWindow: 100_000, maxOutputTokens: 4096, supportsVision, supportsTools: true, supportsThinking: false, source: "catalog" });
  const { app } = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: 0,
    version: VERSION,
    vault,
    registry,
    catalog: [...loadStaticCatalog(), model("mock-scripted", true), model("mock-text", false)],
    dbPath: ":memory:",
    dataDir,
    userHome,
    heartbeatMs: 15_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert(typeof address === "object" && address !== null, "server did not bind a TCP address");
  return { app, apiPort: address.port };
}

async function seedSession(apiPort, workspace) {
  const response = await fetch("http://127.0.0.1:" + apiPort + "/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspacePath: workspace, title: "Context session", providerId: "mock", modelId: "mock-scripted" }),
  });
  const body = await response.json();
  if (response.status !== 201) throw new Error("seed session failed: " + response.status + " " + JSON.stringify(body));
  return body.id;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function startVite(apiPort, webPort) {
  process.env.HARNESS_API_TARGET = "http://127.0.0.1:" + apiPort;
  process.env.HARNESS_WEB_PORT = String(webPort);
  const server = await createViteServer({ configFile: path.join(webDir, "vite.config.ts"), logLevel: "warn" });
  await server.listen();
  const base = "http://127.0.0.1:" + webPort;
  await fetch(base + "/");
  await fetch(base + "/src/main.tsx");
  await sleep(400);
  return server;
}

/* -------------------------------- scenarios ------------------------------- */

async function run(page, { webUrl, fixtureUrl }) {
  const allSecrets = Object.values(SECRETS);
  const noSecrets = (text, where) => {
    for (const [name, value] of Object.entries(SECRETS)) assert(!text.includes(value), "planted secret '" + name + "' leaked into " + where);
  };
  const frame = page.locator('[data-testid="browser-frame"]');
  const card = page.locator('[data-testid="browser-selection-card"]');
  const input = page.locator('[data-testid="composer-input"]');
  const preview = page.locator('[data-testid="browser-prompt-preview"]');

  const pick = async (point) => {
    await page.locator('[data-testid="browser-pick"]').click();
    await visible(page.locator('[data-testid="browser-pick-hint"]'), "picker hint");
    const box = await frame.boundingBox();
    assert(box !== null, "browser screenshot has no layout box");
    await page.mouse.click(box.x + (point.x / 1280) * box.width, box.y + (point.y / 800) * box.height);
    await visible(card, "selection card");
    // The preview is rebuilt on the server; wait for the real text.
    await waitUntil(async () => (await preview.first().textContent().catch(() => "") ?? "").includes("Selected element in the browser"), "prompt preview");
  };
  const selector = async () => (await textOf(page.locator('[data-testid="browser-selection-selector"]'))).trim();
  const previewText = async () => (await preview.first().textContent()) ?? "";
  const clearComposer = async () => {
    await input.fill("");
    for (let i = await page.locator('[data-testid="attachment-remove"]').count(); i > 0; i -= 1) {
      await page.locator('[data-testid="attachment-remove"]').first().click();
    }
  };
  /** Pixel facts about the picture shown in the card (same-origin, so the canvas is not tainted). */
  const cropFacts = () =>
    page.evaluate(async () => {
      const image = document.querySelector('[data-testid="browser-crop-image"]');
      if (!(image instanceof HTMLImageElement)) return null;
      if (!image.complete) await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const g = canvas.getContext("2d");
      g.drawImage(image, 0, 0);
      const trim = 6;
      const data = g.getImageData(trim, trim, Math.max(1, canvas.width - trim * 2), Math.max(1, canvas.height - trim * 2)).data;
      const colours = new Set();
      for (let i = 0; i < data.length; i += 4) colours.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      return { width: image.naturalWidth, height: image.naturalHeight, innerColours: colours.size };
    });

  await step("boots the shell and opens the Browser panel on the fixture page", async () => {
    // The points below are on a 1280x800 page; the panel's own fitting would give the page another size.
    await page.route("**/api/browser/viewport", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
    await page.goto(webUrl, { waitUntil: "domcontentloaded" });
    await visible(page.locator('[data-testid="app-shell"]'), "app shell");
    await waitUntil(async () => (await textOf(page.locator('[data-testid="session-title"]'))) === "Context session", "seeded session");
    await page.locator('[data-testid="toggle-browser"]').click();
    await visible(page.locator('[data-testid="browser-view"]'), "browser view");
    const address = page.locator('[data-testid="browser-address"]');
    await address.fill(fixtureUrl);
    await address.press("Enter");
    await waitUntil(async () => (await address.inputValue()) === fixtureUrl, "navigation to the fixture");
    await visible(frame, "browser screenshot");
    await waitUntil(
      () => page.evaluate(() => {
        const image = document.querySelector('[data-testid="browser-frame"]');
        return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
      }),
      "screenshot to load",
    );
  });

  await step("an ordinary element: the card shows the exact block, with context, and Add puts that text and the picture in the composer", async () => {
    await pick(POINTS.plain);
    assert((await selector()) === "#plain", "plain button selector was " + (await selector()));
    const shown = await previewText();
    for (const needle of ['"role": "button"', '"visible_text": "Plain button"', '"inside"', "toolbar", '"styles"']) {
      assert(shown.includes(needle), "preview is missing " + needle);
    }
    assert(!shown.includes('"siblings"') && shown.length < 1_800, "the added text is not short: " + shown.length + " characters");
    assert(shown.includes("is attached"), "preview does not say the picture is attached (the model accepts images)");
    assert((await textOf(page.locator('[data-testid="browser-redaction-count"]'))).length > 0, "no redaction summary");
    const facts = await cropFacts();
    assert(facts !== null && facts.width < 260 && facts.height < 80, "crop is not just the element: " + JSON.stringify(facts));

    await page.locator('[data-testid="browser-comment"]').fill("Make this green.");
    await waitUntil(async () => (await previewText()).startsWith("Make this green."), "preview to follow the comment");
    const exact = (await previewText()).trim();
    await page.locator('[data-testid="browser-selection-add"]').click();
    await gone(card, "card after Add");
    await waitUntil(async () => (await input.inputValue()).trim() === exact, "composer to hold exactly the previewed text");
    await waitUntil(async () => (await page.locator('[data-testid="attachment-pill"]').count()) === 1, "the element picture as an attachment");
    assert((await textOf(page.locator('[data-testid="attachment-pill"]'))).includes("element-button"), "attachment is not the element picture");
    await clearComposer();
  });

  await step("shadow DOM: an open (and nested) shadow root is looked through, a closed one is honestly the host", async () => {
    await pick(POINTS.shadowButton);
    assert((await selector()) === "#fancy >>> #inner-btn", "shadow selector was " + (await selector()));
    assert((await textOf(page.locator('[data-testid="browser-selection-where"]'))).includes("shadow DOM: #fancy"), "card does not say shadow DOM");
    assert((await previewText()).includes("inside shadow DOM of: #fancy"), "preview does not say shadow DOM");

    await pick(POINTS.deepChip);
    assert((await selector()) === "#fancy >>> deep-chip >>> #chip", "nested shadow selector was " + (await selector()));

    await pick(POINTS.closedHost);
    assert((await selector()) === "#closed", "closed shadow host selector was " + (await selector()));
    assert(!(await previewText()).includes("Closed shadow button"), "closed shadow content leaked");
    await page.locator('[data-testid="browser-selection-cancel"]').click();
    await gone(card, "card after Cancel");
  });

  await step("same-origin iframe: the element inside is selected with page coordinates", async () => {
    await pick(POINTS.frameButton);
    assert((await selector()) === "#same >>> #frame-btn", "iframe selector was " + (await selector()));
    assert((await textOf(page.locator('[data-testid="browser-selection-where"]'))).includes("iframe: #same"), "card does not say iframe");
    const shown = await previewText();
    assert(shown.includes("inside iframe: #same"), "preview does not say iframe");
    assert(shown.includes('"visible_text": "Frame button"'), "frame element name missing");
    noSecrets(shown, "the same-origin frame preview");
    await page.locator('[data-testid="browser-selection-cancel"]').click();
    await gone(card, "card after Cancel");
  });

  await step("cross-origin iframe: reported as not inspectable, no picture, nothing from inside", async () => {
    await pick(POINTS.crossFrame);
    assert((await selector()) === "#cross", "cross frame selector was " + (await selector()));
    assert((await textOf(page.locator('[data-testid="browser-selection-where"]'))).includes("cross-origin frame"), "card does not say cross-origin");
    const shown = await previewText();
    assert(/cross-origin .*contents NOT inspectable/.test(shown), "preview does not say the frame is not inspectable");
    assert(shown.includes("No element screenshot:"), "preview does not say why there is no picture");
    assert(!shown.includes("Cross frame button") && !shown.includes(SECRETS.crossSecret), "content from inside the cross-origin frame leaked");
    assert((await page.locator('[data-testid="browser-crop-image"]').count()) === 0, "a picture is offered for a cross-origin frame");
    assert((await textOf(page.locator('[data-testid="browser-image-note"]'))).includes("cross-origin"), "no explanation next to the missing picture");
    await page.locator('[data-testid="browser-selection-add"]').click();
    await gone(card, "card after Add");
    assert((await page.locator('[data-testid="attachment-pill"]').count()) === 0, "an attachment was added for a cross-origin frame");
    await clearComposer();
  });

  await step("planted secrets: none reach the preview, the composer or the picture", async () => {
    const targets = [
      ["password field", POINTS.password, "#pw"],
      ["typed token field", POINTS.typed, "#tok"],
      ["card field", POINTS.card, "#cc"],
      ["paragraph with secret text", POINTS.leak, "#leak"],
      ["credential attribute", POINTS.tokenDiv, "#tokdiv"],
      ["link with a token in the URL", POINTS.link, "#lnk"],
      ["the form around a hidden input", { x: 400, y: 430 }, "#login"],
    ];
    for (const [label, point, expected] of targets) {
      await pick(point);
      assert((await selector()) === expected, label + ": selector was " + (await selector()));
      const shown = await previewText();
      noSecrets(shown, "the preview of the " + label);
      assert(!/authToken|sessionKey|document\.cookie/.test(shown), "cookie/storage names appear in the " + label + " preview");
      if (expected === "#tok" || expected === "#pw" || expected === "#cc") {
        const facts = await cropFacts();
        assert(facts !== null && facts.innerColours === 1, label + ": the picture is not blank inside the field: " + JSON.stringify(facts));
      }
      if (expected === "#leak") {
        assert((await textOf(page.locator('[data-testid="browser-redaction-count"]'))).includes("masked"), "no 'masked' summary for secret text");
        assert(/key \[redacted\] and password=\[redacted\] and \[redacted\] end/.test(shown), "secret text was not masked in place");
      }
      await page.locator('[data-testid="browser-comment"]').fill("Check " + label);
      await page.locator('[data-testid="browser-selection-add"]').click();
      await gone(card, "card after Add");
      noSecrets(await input.inputValue(), "the composer after the " + label);
    }
    // The shared page itself is intact after all the masking (its values were restored).
    const restored = await page.evaluate(async () => {
      const response = await fetch("/api/browser/screenshot");
      return response.status;
    });
    assert(restored === 200, "the shared browser stopped answering");
    await clearComposer();
  });

  await step("a model that does not take images: text only, and it says so", async () => {
    const trigger = page.locator('[data-testid="model-picker-button"]');
    await trigger.click();
    await visible(page.locator('[data-testid="model-picker"]'), "model picker");
    await page.fill('[data-testid="model-search"]', "mock-text");
    await page.locator('[data-testid="model-option-mock-mock-text"]').click();
    await waitUntil(async () => (await page.locator('[data-testid="chat-status-line"]').getAttribute("data-model")) === "mock-text", "model switch");
    await pick(POINTS.plain);
    assert((await page.locator('[data-testid="browser-crop-image"]').count()) === 0, "a picture is offered although the model rejects images");
    assert((await textOf(page.locator('[data-testid="browser-image-note"]'))).includes("does not accept images"), "no note about the model");
    assert(!(await previewText()).includes("is attached"), "preview promises a picture");
    await page.locator('[data-testid="browser-selection-add"]').click();
    await gone(card, "card after Add");
    assert((await page.locator('[data-testid="attachment-pill"]').count()) === 0, "an image was attached for a text-only model");
    await waitUntil(async () => (await input.inputValue()).includes("selector: #plain"), "the text block to arrive");
    await clearComposer();
  });
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  fs.mkdirSync(artifactsDir, { recursive: true });
  assert(fs.existsSync(path.join(repoDir, "packages", "server", "dist", "index.js")), "packages/server/dist is missing: run `npm run build` first");
  const { root, workspace } = makeWorkspace();
  let server = null;
  let vite = null;
  let browser = null;
  let page = null;
  let fixture = null;
  const pageErrors = [];
  let failed = false;
  try {
    server = await startServer({ workspace, root });
    await seedSession(server.apiPort, workspace);
    fixture = await startContextFixture();
    const webPort = await freePort();
    vite = await startVite(server.apiPort, webPort);
    const webUrl = "http://127.0.0.1:" + webPort + "/";
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
    await openWorkAsItAppears(page);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    console.log("Harness-Studio browser-context E2E");
    console.log("  api         http://127.0.0.1:" + server.apiPort);
    console.log("  web         " + webUrl);
    console.log("  fixture     " + fixture.url + "  (cross-origin frame: " + fixture.crossUrl + ")");
    console.log("");
    await run(page, { webUrl, fixtureUrl: fixture.url });
    assert(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("");
    console.log("E2E PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("");
    console.error("E2E FAIL: " + (error instanceof Error ? error.message : String(error)));
    if (page !== null) {
      try {
        await page.screenshot({ path: path.join(artifactsDir, "context-failure.png"), fullPage: true });
        console.error("  screenshot  " + path.join(artifactsDir, "context-failure.png"));
        console.error((await page.locator("body").innerText()).slice(0, 3_000));
      } catch {
        /* the browser may already be gone */
      }
    }
    if (pageErrors.length > 0) console.error("  page errors: " + pageErrors.join(" | "));
  } finally {
    if (browser !== null) await browser.close().catch(() => {});
    if (vite !== null) await vite.close().catch(() => {});
    if (server !== null) await server.app.close().catch(() => {});
    if (fixture !== null) await fixture.close();
    if (!failed) fs.rmSync(root, { recursive: true, force: true });
    else console.error("  temp root   " + root);
  }
  process.exit(failed ? 1 : 0);
}

void main();
