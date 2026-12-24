#!/usr/bin/env node
/**
 * Phase 7 end-to-end gate (master §11).
 *
 * Plain Node + the `playwright` *library* (not @playwright/test) so the gate
 * needs no extra test runner:
 *
 *   1. throwaway workspace + data dir + in-memory SQLite,
 *   2. the real Fastify server (`buildApp`) with a scripted MockProvider,
 *   3. the real Vite dev server (proxy → API, SSE unbuffered),
 *   4. Chromium drives the actual UI through the seven gate scenarios:
 *      provider/model selection, `/` + `@` menus, streaming tool cards with
 *      diffs, inline permission approval, the live Todo panel, browser
 *      element annotation, and fork + reload/hydration.
 *
 * Exits non-zero on the first failed assertion, writing a screenshot and the
 * visible page text to `harness-studio-e2e/` in the temp directory.
 */
import fs from "node:fs";
import http from "node:http";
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

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..", "..");
const repoDir = path.resolve(webDir, "..", "..");
const artifactsDir = path.join(os.tmpdir(), "harness-studio-e2e");

const TURN_TIMEOUT = 60_000;
const UI_TIMEOUT = 30_000;

/* ------------------------------- mock script ------------------------------ */

/**
 * Four model calls in one user turn:
 *   1. thinking + text + TodoWrite      (tool_use)
 *   2. Read + Edit                      (tool_use) → Edit asks for approval
 *   3. Bash `echo hello-e2e`            (tool_use) → Bash asks for approval
 *   4. final text + usage + stop
 */
const SCRIPTS = [
  [
    { type: "thinking", chunks: ["Plan: ", "read the file, ", "edit the return value, ", "then verify."] },
    { type: "text", chunks: ["I'll update `alpha()` in `src/alpha.ts`.\n"] },
    {
      type: "tool",
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Read src/alpha.ts", status: "completed", priority: "high" },
          { content: "Edit alpha() to return 42", status: "in_progress", priority: "high" },
          { content: "Run the echo check", status: "pending", priority: "low" },
        ],
      },
    },
    { type: "usage", inputTokens: 120, outputTokens: 40 },
    { type: "finish", reason: "tool_use" },
  ],
  [
    { type: "tool", name: "Read", input: { file_path: "src/alpha.ts" } },
    {
      type: "tool",
      name: "Edit",
      input: {
        file_path: "src/alpha.ts",
        old_string: "  return 1;",
        new_string: "  return 42;",
      },
    },
    { type: "usage", inputTokens: 180, outputTokens: 30 },
    { type: "finish", reason: "tool_use" },
  ],
  [
    {
      type: "tool",
      name: "Bash",
      input: { command: "echo hello-e2e", description: "E2E echo check" },
    },
    { type: "usage", inputTokens: 210, outputTokens: 18 },
    { type: "finish", reason: "tool_use" },
  ],
  [
    { type: "text", chunks: ["Done: `alpha()` now returns 42 ", "and the echo printed hello-e2e."] },
    { type: "usage", inputTokens: 240, outputTokens: 24 },
    { type: "finish", reason: "stop" },
  ],
];

/* --------------------------------- helpers -------------------------------- */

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

async function hidden(locator, label, timeout = UI_TIMEOUT) {
  try {
    await locator.first().waitFor({ state: "detached", timeout });
  } catch {
    throw new Error(label + " never went away");
  }
}

async function textOf(locator) {
  return (await locator.first().textContent()) ?? "";
}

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, "AGENTS.md"),
    "# E2E workspace\n\nKeep diffs minimal and explain them briefly.\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(workspace, "src", "alpha.ts"),
    "export function alpha(): number {\n  return 1;\n}\n",
    "utf-8",
  );
  fs.writeFileSync(path.join(workspace, "src", "beta.ts"), "export const beta = 2;\n", "utf-8");
  return { root, workspace };
}

async function startServer({ workspace, root }) {
  const dataDir = path.join(root, "data");
  const userHome = path.join(root, "home");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });

  const registry = createDefaultRegistry();
  registry.register(new MockProvider({ scripts: SCRIPTS, delayMs: 12 }));

  const vault = new Vault({
    dataDir,
    keyring: new MemorySecretStore("os-keyring"),
    fileStore: null,
  });

  const { app } = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: 0,
    version: VERSION,
    vault,
    registry,
    // The stand-in isn't in the app's own list, so this test adds it.
    catalog: [
      ...loadStaticCatalog(),
      { provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: true, supportsTools: true, supportsThinking: true, source: "catalog" },
    ],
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

/** Seeds one titled session so the UI never races its own bootstrap creation. */
async function seedSession(apiPort, workspace) {
  const response = await fetch("http://127.0.0.1:" + apiPort + "/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspacePath: workspace,
      title: "E2E session",
      providerId: "mock",
      modelId: "mock-scripted",
    }),
  });
  const body = await response.json();
  if (response.status !== 201) {
    throw new Error("seed session failed: " + response.status + " " + JSON.stringify(body));
  }
  return body.id;
}

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Selection fixture</title>
    <style>
      body { margin: 0; font-family: sans-serif; }
      #save { position: absolute; left: 100px; top: 120px; width: 220px; height: 64px; font-size: 20px; }
      .note { position: absolute; left: 100px; top: 220px; width: 320px; padding: 12px; border: 1px solid #ccc; }
    </style>
  </head>
  <body>
    <button id="save" class="primary" data-testid="save">Save changes</button>
    <p class="note">A fixture paragraph for annotation.</p>
  </body>
</html>`;

/** A tiny page the shared browser can select elements on, with fixed geometry. */
async function startFixture() {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(FIXTURE_HTML);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(typeof address === "object" && address !== null, "fixture server did not bind");
  return { server, url: "http://127.0.0.1:" + address.port + "/" };
}

async function startVite(apiPort, webPort) {
  process.env.HARNESS_API_TARGET = "http://127.0.0.1:" + apiPort;
  process.env.HARNESS_WEB_PORT = String(webPort);
  const server = await createViteServer({
    configFile: path.join(webDir, "vite.config.ts"),
    logLevel: "warn",
  });
  await server.listen();
  // Warm the module graph so the first real page load cannot race a dep
  // re-optimization reload.
  const base = "http://127.0.0.1:" + webPort;
  await fetch(base + "/");
  await fetch(base + "/src/main.tsx");
  await sleep(400);
  return server;
}

/* -------------------------------- scenarios ------------------------------- */

async function run(page, { workspace, apiPort, webUrl, sessionId, fixtureUrl }) {
  /* 1 ── shell + default session ------------------------------------------ */
  await step("boots the shell and hydrates the seeded session", async () => {
    await page.goto(webUrl, { waitUntil: "domcontentloaded" });
    await visible(page.locator('[data-testid="app-shell"]'), "app shell");
    await visible(page.locator('[data-testid="composer-input"]'), "composer");
    await waitUntil(
      async () => (await textOf(page.locator('[data-testid="session-title"]'))) === "E2E session",
      "seeded session title",
    );
    await visible(page.locator('[data-testid="session-rail"]'), "session rail");
    await visible(page.locator('[data-testid="usage-pill"]'), "usage pill");
  });

  /* 2 ── provider / model selection --------------------------------------- */
  await step("selects a provider and model from the picker", async () => {
    const trigger = page.locator('[data-testid="model-picker-button"]');
    await trigger.click();
    await visible(page.locator('[data-testid="model-picker"]'), "model picker");

    const mockOption = page.locator('[data-testid="model-option-mock-mock-scripted"]');
    await visible(mockOption, "mock-scripted option");
    assert(
      (await mockOption.getAttribute("data-active")) === "true",
      "mock-scripted is not marked active before switching",
    );

    // Switch to another provider through the searchable picker…
    await page.fill('[data-testid="model-search"]', "anthropic");
    const other = page.locator('[data-testid^="model-option-anthropic-"]').first();
    await visible(other, "anthropic model option");
    const otherTestId = (await other.getAttribute("data-testid")) ?? "";
    const otherModelId = otherTestId.replace("model-option-anthropic-", "");
    await other.click();
    // The status line above the composer carries the exact provider + model id.
    const statusLine = page.locator('[data-testid="chat-status-line"]');
    await waitUntil(
      async () => (await statusLine.getAttribute("data-model")) === otherModelId,
      "status line to show the anthropic model",
    );
    assert(
      (await textOf(trigger)).toLowerCase().includes("anthropic"),
      "picker pill lost the anthropic provider label",
    );
    assert(
      (await textOf(statusLine.locator('[data-testid="chat-status-model"]'))).toLowerCase().includes("anthropic"),
      "status line lost the provider name",
    );

    // …and back to the scripted mock provider.
    await trigger.click();
    await visible(page.locator('[data-testid="model-picker"]'), "model picker (reopen)");
    await page.fill('[data-testid="model-search"]', "mock");
    await mockOption.click();
    await waitUntil(
      async () => (await statusLine.getAttribute("data-model")) === "mock-scripted",
      "status line to show mock-scripted",
    );
  });

  /* 3 ── composer grammar: `/`, `@` and system uploads -------------------- */
  await step("opens the `/` menu, mentions a workspace file and uploads one from the system", async () => {
    const input = page.locator('[data-testid="composer-input"]');
    await input.click();
    await input.pressSequentially("/", { delay: 20 });

    const slashMenu = page.locator('[data-testid="slash-menu"]');
    await visible(slashMenu, "slash menu");
    await visible(page.locator('[data-testid="slash-item-/help"]'), "/help entry");
    const commandCount = await slashMenu.locator('[data-testid^="slash-item-"]').count();
    assert(commandCount >= 2, "slash menu exposed fewer than two builtin commands");
    await input.press("Escape");
    await hidden(slashMenu, "slash menu after Escape");

    await input.fill("Make alpha return 42.");
    await input.click();
    await input.press("End");
    await input.pressSequentially(" @", { delay: 20 });

    const mentionMenu = page.locator('[data-testid="mention-menu"]');
    await visible(mentionMenu, "mention menu");
    const alphaEntry = page.locator('[data-testid="mention-item-src/alpha.ts"]');
    await visible(alphaEntry, "src/alpha.ts mention entry");
    await alphaEntry.click();

    await waitUntil(
      async () => (await input.inputValue()).includes("@src/alpha.ts"),
      "@ mention to be inserted",
    );
    const pills = page.locator('[data-testid="attachment-pill"]');
    await visible(pills, "attachment pill");
    assert((await pills.count()) === 1, "expected exactly one attachment pill after the mention");
    assert((await textOf(pills)).includes("alpha.ts"), "attachment pill lacks the file name");
    assert(
      (await pills.first().getAttribute("title")) === "src/alpha.ts",
      "attachment pill lost the workspace path",
    );

    // The pill row exposes a real system file picker. Playwright fills the
    // hidden input exactly as the OS dialog would.
    await visible(page.locator('[data-testid="composer-upload"]'), "upload button");
    const fileInput = page.locator('[data-testid="composer-file-input"]');
    await fileInput.setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("uploaded e2e\n", "utf-8"),
    });
    await waitUntil(
      async () => (await pills.count()) === 2,
      "uploaded attachment pill",
    );
    const uploadPill = pills.filter({ hasText: "notes.txt" });
    assert((await uploadPill.count()) === 1, "uploaded file is not shown as a pill");
    assert(
      (await uploadPill.getAttribute("data-attachment-type")) === "file",
      "text upload is not typed as a file",
    );
    const uploadedPath = path.join(workspace, ".harness", "uploads", sessionId, "notes.txt");
    assert(fs.existsSync(uploadedPath), "uploaded bytes are not in the workspace");
    assert(
      fs.readFileSync(uploadedPath, "utf-8") === "uploaded e2e\n",
      "uploaded bytes were changed in transit",
    );

    // Removing the pill also removes the file; uploading it again works.
    await uploadPill.locator('[data-testid="attachment-remove"]').click();
    await waitUntil(async () => (await pills.count()) === 1, "upload pill removal");
    assert(!fs.existsSync(uploadedPath), "removing the pill did not delete the upload");
    await fileInput.setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("uploaded e2e\n", "utf-8"),
    });
    await waitUntil(async () => (await pills.count()) === 2, "re-uploaded attachment pill");
  });

  /* 4 ── streaming turn: tools, permissions, diffs, todos ---------------- */
  await step("streams the turn: reasoning, todos, tool cards and approvals", async () => {
    await page.locator('[data-testid="composer-send"]').click();

    const userTurn = page.locator('[data-testid="user-turn"]').first();
    await visible(userTurn, "user turn");
    assert((await textOf(userTurn)).includes("@src/alpha.ts"), "user turn lost the mention");
    assert(
      (await userTurn.locator('[data-testid="attachment-pill"]').count()) === 2,
      "user turn lost an attachment (mention + upload)",
    );

    await visible(page.locator('[data-testid="thinking-block"]'), "thinking block");
    await waitUntil(
      async () => ((await textOf(page.locator('[data-testid="thinking-block"]'))).length > 0),
      "streamed reasoning text",
    );

    // Live Todo panel: TodoWrite lands before any permission prompt.
    await waitUntil(
      async () => (await page.locator('[data-testid="todo-item"]').count()) === 3,
      "three live todo items",
    );
    const inProgress = page.locator('[data-testid="todo-item"][data-status="in_progress"]');
    assert((await inProgress.count()) === 1, "todo panel lost the single in_progress item");
    assert(
      (await textOf(inProgress)).includes("Edit alpha()"),
      "in_progress todo does not match the scripted plan",
    );

    await visible(page.locator('[data-testid="tool-card"][data-hs-tool="Read"]'), "Read tool card");

    // Inline permission approval for Edit, with a diff preview.
    const editBanner = page.locator('[data-testid="permission-banner"][data-hs-tool="Edit"]');
    await visible(editBanner, "Edit permission banner");
    assert(
      (await textOf(editBanner)).includes("src/alpha.ts"),
      "Edit banner does not identify the target file",
    );
    const previewDiff = editBanner.locator('[data-testid="permission-diff"]');
    await visible(previewDiff, "permission diff preview");
    await visible(
      previewDiff.locator('[data-testid="diff-row-add"]'),
      "permission diff added row",
    );
    assert(
      (await textOf(previewDiff)).includes("return 42"),
      "permission diff does not preview the new line",
    );
    await editBanner.locator('[data-testid="permission-allow-once"]').click();
    await hidden(editBanner, "Edit permission banner after approval");

    // Inline approval for Bash.
    const bashBanner = page.locator('[data-testid="permission-banner"][data-hs-tool="Bash"]');
    await visible(bashBanner, "Bash permission banner");
    assert(
      (await textOf(bashBanner)).includes("echo hello-e2e"),
      "Bash banner does not show the command",
    );
    await bashBanner.locator('[data-testid="permission-allow-once"]').click();
    await hidden(bashBanner, "Bash permission banner after approval");

    // Final assistant text streams before the turn completes.
    await waitUntil(
      async () => {
        const last = page.locator('[data-testid="assistant-text"]').last();
        return ((await last.count()) > 0 && (await textOf(last)).includes("hello-e2e")) === true;
      },
      "final streamed assistant text",
    );

    await waitUntil(
      async () => (await page.locator('[data-testid="composer-stop"]').count()) === 0,
      "turn completion",
      TURN_TIMEOUT,
    );
  });

  /* 5 ── post-turn transcript: diff, output, files ---------------------- */
  await step("renders the completed diff, command output and edited file", async () => {
    const bashCard = page.locator(
      '[data-testid="tool-card"][data-hs-tool="Bash"][data-hs-state="done"]',
    );
    await visible(bashCard, "completed Bash tool card");
    await bashCard.locator("button").first().click();
    const bashOutput = bashCard.locator('[data-testid="tool-output"]');
    await visible(bashOutput, "Bash output");
    assert((await textOf(bashOutput)).includes("hello-e2e"), "Bash output is missing hello-e2e");

    const editCard = page.locator('[data-testid="tool-card"][data-hs-tool="Edit"]');
    await visible(editCard, "Edit tool card");
    const editHeader = await textOf(editCard.locator("button").first());
    assert(editHeader.includes("+1"), "Edit card header is missing the +1 stat");
    assert(editHeader.includes("−1"), "Edit card header is missing the −1 stat");
    await editCard.locator("button").first().click();
    const addRow = editCard.locator('[data-testid="diff-row-add"]').first();
    await visible(addRow, "Edit diff added row");
    assert((await textOf(addRow)).includes("return 42"), "diff row is missing the new return value");

    const readCard = page.locator('[data-testid="tool-card"][data-hs-tool="Read"]');
    await readCard.locator("button").first().click();
    assert(
      (await textOf(readCard.locator('[data-testid="tool-output"]'))).includes("return 1;"),
      "Read card does not show the original source",
    );

    // The tool actually mutated the workspace on disk.
    const onDisk = fs.readFileSync(path.join(workspace, "src", "alpha.ts"), "utf-8");
    assert(onDisk.includes("return 42;"), "src/alpha.ts was not edited on disk");
    assert(!onDisk.includes("return 1;"), "src/alpha.ts still contains the old return value");

    // The context panel opens from the usage pill and lists the plan this turn produced.
    await page.locator('[data-testid="usage-pill"]').click();
    const contextPanel = page.locator('[data-testid="inspector"]');
    await visible(contextPanel, "context panel");
    assert((await textOf(contextPanel)).includes("Context window"), "context panel has no context-window section");
    assert(
      (await contextPanel.locator('[data-testid="todo-item"][data-status="completed"]').count()) >= 1,
      "no completed todo survived the turn",
    );
  });

  /* 6 ── browser element annotation --------------------------------------- */
  await step("selects an element in the browser and adds it to the prompt", async () => {
    await page.locator('[data-testid="toggle-browser"]').click();
    await visible(page.locator('[data-testid="browser-view"]'), "browser view");

    const address = page.locator('[data-testid="browser-address"]');
    await address.fill(fixtureUrl);
    await address.press("Enter");
    await waitUntil(
      async () => (await address.inputValue()) === fixtureUrl,
      "browser to navigate to the fixture",
    );

    const frame = page.locator('[data-testid="browser-frame"]');
    await visible(frame, "browser screenshot");
    await waitUntil(
      () =>
        page.evaluate(() => {
          const image = document.querySelector('[data-testid="browser-frame"]');
          return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
        }),
      "browser screenshot to load",
    );

    await page.locator('[data-testid="browser-pick"]').click();
    await visible(page.locator('[data-testid="browser-pick-hint"]'), "picker hint");

    // The fixture button occupies (100,120)-(320,184) in CSS pixels; map using the active browser viewport size.
    const bStatus = await (await fetch("http://127.0.0.1:" + apiPort + "/api/browser")).json();
    const viewW = bStatus.width || 1280;
    const viewH = bStatus.height || 800;
    const box = await frame.boundingBox();
    assert(box !== null, "browser screenshot has no layout box");
    await page.mouse.click(box.x + (210 / viewW) * box.width, box.y + (152 / viewH) * box.height);

    const card = page.locator('[data-testid="browser-selection-card"]');
    await visible(card, "selection card");
    assert(
      (await textOf(page.locator('[data-testid="browser-selection-selector"]'))) === "#save",
      "the selected element did not resolve to the fixture button",
    );
    assert((await textOf(card)).includes("Save changes"), "selection card lost the element text");

    const comment = page.locator('[data-testid="browser-comment"]');
    await comment.fill("Make this button say Publish.");
    await page.locator('[data-testid="browser-selection-add"]').click();
    await hidden(card, "selection card after adding to the prompt");

    const input = page.locator('[data-testid="composer-input"]');
    await waitUntil(
      async () => {
        const value = await input.inputValue();
        return value.includes("selector: #save") && value.includes("Make this button say Publish.");
      },
      "annotation in the composer",
    );
    assert(
      (await input.inputValue()).includes("page: " + fixtureUrl),
      "annotation lost the page URL",
    );

    // Restore the composer and layout for the fork scenario.
    await input.fill("");
    await page.locator('[data-testid="work-panel-close"]').click();
    await waitUntil(
      async () => !(await page.locator('[data-testid="work-panel"]').isVisible()),
      "browser panel to hide",
    );
    await visible(page.locator('[data-testid="inspector"]'), "inspector after closing the panel");
  });

  /* 7 ── fork + reload/hydration, and resume the original session -------- */
  await step("forks from the first user turn and resumes both sessions", async () => {
    const originalUrl = page.url();
    assert(/#\/s\//.test(originalUrl), "the URL does not carry the session hash");

    const firstUser = page.locator('[data-testid="user-turn"]').first();
    await firstUser.hover();
    const forkButton = firstUser.locator('[data-testid="fork-turn"]');
    await visible(forkButton, "fork-from-here action");
    await forkButton.click();

    await waitUntil(
      async () => (await textOf(page.locator('[data-testid="session-title"]'))) === "E2E session (fork)",
      "forked session title",
    );
    assert((await page.locator('[data-testid="user-turn"]').count()) === 1, "fork copied extra turns");
    assert(
      (await page.locator('[data-testid="tool-card"]').count()) === 0,
      "fork copied tool calls that happened after the fork point",
    );

    // Title/session must survive a full reload (SQLite, not just Zustand).
    await page.reload({ waitUntil: "domcontentloaded" });
    await visible(page.locator('[data-testid="app-shell"]'), "app shell after fork reload");
    await waitUntil(
      async () => (await textOf(page.locator('[data-testid="session-title"]'))) === "E2E session (fork)",
      "forked title after reload",
    );

    // Re-open the original session and let REST hydration rebuild the stream.
    await page.goto(originalUrl, { waitUntil: "domcontentloaded" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await visible(page.locator('[data-testid="session-stream"]'), "stream after hydration");
    await waitUntil(
      async () => (await textOf(page.locator('[data-testid="session-title"]'))) === "E2E session",
      "original title after hydration",
    );

    const userTurn = page.locator('[data-testid="user-turn"]').first();
    await visible(userTurn, "hydrated user turn");
    const hydratedPills = userTurn.locator('[data-testid="attachment-pill"]');
    assert(
      (await hydratedPills.count()) === 2,
      "hydrated user turn lost its attachments (mention + upload)",
    );
    assert(
      (await hydratedPills.filter({ hasText: "src/alpha.ts" }).count()) === 1,
      "hydrated mention pill lost its path",
    );
    const hydratedUpload = hydratedPills.filter({ hasText: "notes.txt" });
    assert((await hydratedUpload.count()) === 1, "hydrated upload pill lost its name");

    await visible(page.locator('[data-testid="tool-card"][data-hs-tool="TodoWrite"]'), "hydrated TodoWrite card");
    await visible(page.locator('[data-testid="tool-card"][data-hs-tool="Read"]'), "hydrated Read card");
    const editCard = page.locator('[data-testid="tool-card"][data-hs-tool="Edit"]');
    await visible(editCard, "hydrated Edit card");
    const editHeader = await textOf(editCard.locator("button").first());
    assert(editHeader.includes("+1"), "hydrated Edit card lost its diff stats");

    await visible(page.locator('[data-testid="thinking-block"]'), "hydrated thinking block");
    await waitUntil(
      async () => (await page.locator('[data-testid="todo-item"]').count()) === 3,
      "hydrated todo list",
    );

    const bashCard = page.locator(
      '[data-testid="tool-card"][data-hs-tool="Bash"][data-hs-state="done"]',
    );
    await visible(bashCard, "hydrated Bash card");
    await bashCard.locator("button").first().click();
    const bashOutput = bashCard.locator('[data-testid="tool-output"]');
    await visible(bashOutput, "hydrated Bash output");
    assert(
      (await textOf(bashOutput)).includes("hello-e2e"),
      "hydrated Bash card lost its captured output",
    );

    // Sanity: the hydrated session is still the one the API reports.
    const detail = await fetch(
      "http://127.0.0.1:" + apiPort + "/api/sessions/" + originalUrl.split("#/s/")[1].split(/[/?#]/)[0],
    );
    assert(detail.status === 200, "the harness API cannot re-read the original session");
  });
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  fs.mkdirSync(artifactsDir, { recursive: true });
  assert(
    fs.existsSync(path.join(repoDir, "packages", "server", "dist", "index.js")),
    "packages/server/dist is missing — run `npm run build` first",
  );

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
    const apiPort = server.apiPort;
    const sessionId = await seedSession(apiPort, workspace);
    fixture = await startFixture();

    // Free port for Vite, chosen by the OS and then released to Vite.
    const probe = await import("node:net").then(
      (net) =>
        new Promise((resolve, reject) => {
          const srv = net.createServer();
          srv.on("error", reject);
          srv.listen(0, "127.0.0.1", () => {
            const address = srv.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            srv.close(() => resolve(port));
          });
        }),
    );
    const webPort = probe;
    assert(webPort > 0, "could not reserve a web port");

    vite = await startVite(apiPort, webPort);
    const webUrl = "http://127.0.0.1:" + webPort + "/";

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
    await openWorkAsItAppears(page);
    page.on("pageerror", (error) => pageErrors.push(error.message));

    console.log("Harness-Studio Phase 7 E2E");
    console.log("  workspace   " + workspace);
    console.log("  api         http://127.0.0.1:" + apiPort);
    console.log("  web         " + webUrl);
    console.log("  fixture     " + fixture.url);
    console.log("");

    await run(page, { workspace, apiPort, webUrl, sessionId, fixtureUrl: fixture.url });

    assert(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));

    console.log("");
    console.log("E2E PASS — " + assertions + " assertions across 7 scenarios");
  } catch (error) {
    failed = true;
    console.error("");
    console.error("E2E FAIL — " + (error instanceof Error ? error.message : String(error)));
    if (page !== null) {
      try {
        await page.screenshot({ path: path.join(artifactsDir, "failure.png"), fullPage: true });
        const body = (await page.locator("body").innerText()).slice(0, 4_000);
        fs.writeFileSync(path.join(artifactsDir, "failure.txt"), body, "utf-8");
        console.error("  screenshot  " + path.join(artifactsDir, "failure.png"));
        console.error("  page text   " + path.join(artifactsDir, "failure.txt"));
        console.error("");
        console.error(body);
      } catch {
        /* the browser may already be gone */
      }
    }
    if (pageErrors.length > 0) console.error("  page errors: " + pageErrors.join(" | "));
  } finally {
    if (browser !== null) await browser.close().catch(() => {});
    if (vite !== null) await vite.close().catch(() => {});
    if (server !== null) await server.app.close().catch(() => {});
    if (fixture !== null) await new Promise((resolve) => fixture.server.close(resolve));
    if (!failed) fs.rmSync(root, { recursive: true, force: true });
    else console.error("  temp root   " + root);
  }

  process.exit(failed ? 1 : 0);
}

void main();
