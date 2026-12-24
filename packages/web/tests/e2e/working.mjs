#!/usr/bin/env node
/**
 * Browser test of working alongside a run: seeing what's behind "Working", sending a
 * message while it runs, taking one back, stopping a background program, and choosing a
 * folder that doesn't exist yet. Needs `npm run build` first.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";
import { openWorkAsItAppears } from "./open-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const PORT = 47992;
const TIMEOUT = 15_000;

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bash = (command, extra = {}) => [
  { type: "tool", name: "Bash", input: { command, ...extra } },
  { type: "finish", reason: "tool_use" },
];
const say = (text) => [{ type: "text", chunks: [text] }, { type: "finish", reason: "stop" }];
const pause = (ms) => 'node -e "setTimeout(()=>{},' + ms + ')"';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-working-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const server = path.join(workspace, "srv.js");
  fs.writeFileSync(server, "require('http').createServer((q,s)=>s.end('up')).listen(0,'127.0.0.1')");

  const registry = testRegistry();
  registry.register(new MockProvider({
    scripts: [
      bash(pause(4000)),
      say("Answered: MANGO"),
      bash(pause(30000)),
      say("Answered: BANANA"),
      bash("node srv.js", { run_in_background: true }),
      say("Started it."),
      say("You're welcome."),
      bash(pause(45000)),
      say("Carried on after Ctrl+B."),
      bash(pause(45000)),
      say("Answered: KIWI"),
      bash(pause(4000)),
      say("Finished the third job."),
      bash(pause(5000)),
      say("Finished the fourth job."),
      say("Saw the shell output."),
    ],
  }));
  const { app, ctx } = buildApp({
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
  const base = "http://127.0.0.1:" + PORT;
  const created = await app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: workspace, title: "Working", providerId: "mock", modelId: "mock-scripted", mode: "bypass" } });
  const sessionId = created.json().id;
  const detail = async () => (await app.inject({ method: "GET", url: "/api/sessions/" + sessionId })).json();
  const idle = async () => {
    for (let i = 0; i < 300; i++) {
      const d = await detail();
      if (!d.busy && d.queuedMessages.length === 0) return d;
      await wait(100);
    }
    throw new Error("the session stayed busy");
  };

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await openWorkAsItAppears(page);
  page.setDefaultTimeout(TIMEOUT);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const T = (id) => page.locator('[data-testid="' + id + '"]');
  let failed = false;

  try {
    await page.goto(base);
    await T("composer-input").waitFor();

    // Clicking "Working" shows what's behind it, and typing doesn't have to wait.
    await T("composer-input").fill("first job");
    await T("composer-input").press("Enter");
    await T("activity-toggle").click();
    await T("process-panel").waitFor();
    await T("process-row").first().waitFor();
    check((await T("process-row").first().innerText()).includes("Bash"), "the panel should list the running step");
    await T("composer-input").fill("this one I take back");
    check(await T("composer-send").isEnabled(), "sending should work during a run");
    await T("composer-input").press("Enter");
    await T("queued-message").first().waitFor();
    await T("queued-cancel").first().click();
    await T("queued-message").first().waitFor({ state: "detached" });
    await T("composer-input").fill("also say MANGO");
    await T("composer-input").press("Enter");
    await T("queued-message").first().waitFor();
    let done = await idle();
    const users = JSON.stringify(done.messages.filter((m) => m.role === "user"));
    check(users.includes("also say MANGO"), "the queued message should reach the agent");
    check(!users.includes("this one I take back"), "a message taken back should never be sent");

    // Stop ends the running command straight away, then what's queued goes out.
    await T("composer-input").fill("second job");
    await T("composer-input").press("Enter");
    await T("composer-stop").waitFor();
    await wait(1500);
    await T("composer-input").fill("then say BANANA");
    await T("composer-input").press("Enter");
    await T("queued-message").first().waitFor();
    const stopped = Date.now();
    await T("composer-stop").click();
    done = await idle();
    check(Date.now() - stopped < 15_000, "Stop should end a 30-second command early");
    check(JSON.stringify(done.messages).includes("Answered: BANANA"), "what was queued should go out after Stop");

    // A program left running shows in the same panel, and can be stopped there.
    await T("composer-input").fill("start the server");
    await T("composer-input").press("Enter");
    await idle();
    await T("run-summary").waitFor();
    await T("background-process").first().waitFor();

    // It stays reachable after a reply that used no tools.
    await T("composer-input").fill("thanks");
    await T("composer-input").press("Enter");
    await idle();
    await T("background-summary").waitFor();
    await T("background-process-stop").first().click();
    await T("background-summary").waitFor({ state: "detached" });
    const processes = (await app.inject({ method: "GET", url: "/api/processes" })).json().processes;
    check(processes.length === 1 && !processes[0].running, "the stopped program should no longer be running");

    // Work folds into one line: closing it hides the cards, opening it shows them again.
    const withCards = page.locator('[data-testid="work-group"]').filter({ has: page.locator('[data-testid="tool-card"]') }).first();
    await withCards.waitFor();
    // Pinned by its lasting id: once closed it has no cards, so the filter above would move on.
    const group = page.locator('[data-testid="work-group"][data-anchor="' + (await withCards.getAttribute("data-anchor")) + '"]');
    check((await group.locator('[data-testid="work-group-toggle"]').innerText()).includes("Bash"), "the folded line should name the tool it ran");
    await group.locator('[data-testid="work-group-toggle"]').click();
    await group.locator('[data-testid="work-group-body"]').waitFor({ state: "detached" });
    check((await group.getAttribute("data-open")) === "false", "a closed work line should hide its steps");
    await group.locator('[data-testid="work-group-toggle"]').click();
    await group.locator('[data-testid="tool-card"]').first().waitFor();
    check((await group.getAttribute("data-open")) === "true", "clicking the line should show its steps again");

    // Ctrl+B moves a running command to the background, and the run carries on without it.
    const runningBash = page.locator('[data-testid="tool-card"][data-hs-tool="Bash"][data-hs-state="running"]');
    const running = async () => (await app.inject({ method: "GET", url: "/api/processes" })).json().processes.filter((p) => p.running).length;
    await T("composer-input").fill("a long job");
    await T("composer-input").press("Enter");
    await runningBash.first().waitFor();
    const railBefore = await T("session-rail").isVisible();
    const pressed = Date.now();
    await page.keyboard.press("Control+b");
    done = await idle();
    check(Date.now() - pressed < 20_000, "Ctrl+B should not wait for a 45-second command");
    check(JSON.stringify(done.toolCalls).includes("moved this command to the background"), "the result should say the command moved");
    check((await running()) === 1, "the moved command should still be running");
    check((await T("session-rail").isVisible()) === railBefore, "Ctrl+B on a running command should leave the sessions alone");
    await T("composer-stop").waitFor({ state: "detached" });
    await runningBash.first().waitFor({ state: "detached" });

    // With nothing running, it still shows and hides the sessions.
    await page.keyboard.press("Control+b");
    await page.waitForFunction((was) => (document.querySelector('[data-testid="session-rail"]') !== null) !== was, railBefore);
    await page.keyboard.press("Control+b");
    await page.waitForFunction((was) => (document.querySelector('[data-testid="session-rail"]') !== null) === was, railBefore);

    // Ctrl+Enter sends what's typed now: the command moves aside and the agent reads it in this run.
    await T("composer-input").fill("another long job");
    await T("composer-input").press("Enter");
    await runningBash.first().waitFor();
    const typedAt = Date.now();
    await T("composer-input").fill("say KIWI");
    await T("composer-input").press("Control+Enter");
    done = await idle();
    check(Date.now() - typedAt < 20_000, "Ctrl+Enter should not wait for a 45-second command");
    check(JSON.stringify(done.messages).includes("say KIWI") && JSON.stringify(done.messages).includes("Answered: KIWI"), "the message should be read and answered");
    check((await T("composer-input").inputValue()) === "", "the draft should have gone");
    check((await running()) === 2, "that command should still be running too");

    // A command typed during a run waits for its end, and says so.
    await T("composer-input").fill("a third job");
    await T("composer-input").press("Enter");
    await runningBash.first().waitFor();
    await T("composer-input").fill("/help");
    await T("composer-input").press("Escape");
    await T("composer-input").press("Enter");
    await T("queued-message").first().waitFor();
    check((await T("queued-message").first().innerText()).includes("after this run"), "a queued command should say when it runs");
    done = await idle();
    check(JSON.stringify(done.messages).includes("Finished the third job."), "the run should have finished first");
    await page.getByText("/compact").first().waitFor();
    check((await T("composer-stop").count()) === 0, "a built-in command should not leave the app looking busy");
    await T("composer-input").fill("/help");
    await T("composer-input").press("Escape");
    await T("composer-input").press("Enter");
    await wait(300);
    check((await T("composer-stop").count()) === 0, "a built-in command run while idle should not leave the app looking busy");

    // Up takes back what's queued, ahead of what's being typed, and it can be sent again.
    await T("composer-input").fill("a fourth job");
    await T("composer-input").press("Enter");
    await runningBash.first().waitFor();
    await T("composer-input").fill("rethink this");
    await T("composer-input").press("Enter");
    await T("queued-message").first().waitFor();
    await T("composer-input").fill("my draft");
    await T("composer-input").press("Home");
    await T("composer-input").press("ArrowUp");
    await T("queued-message").first().waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('[data-testid="composer-input"]').value === "rethink this\nmy draft");
    await T("composer-input").fill("");
    done = await idle();
    check(!JSON.stringify(done.messages).includes("rethink this"), "text taken back should not be sent");

    // ! runs a command directly, and the agent answers what it printed.
    await T("composer-input").fill('!node -p "6*7"');
    await T("composer-input").press("Enter");
    await page.getByText("Saw the shell output.").first().waitFor();
    done = await idle();
    check(JSON.stringify(done.messages).includes("42"), "the command's output should join the conversation");

    // A folder that doesn't exist yet is offered, not refused, and work goes there.
    const fresh = path.join(root, "brand new project");
    await T("workspace-switcher").click();
    await T("workspace-path-input").fill(fresh);
    await T("workspace-submit").click();
    await T("workspace-missing").waitFor();
    check(!fs.existsSync(fresh), "nothing should be created before the user agrees");
    await T("workspace-submit").click();
    await T("workspace-dialog").waitFor({ state: "detached" });
    check(fs.statSync(fresh).isDirectory(), "the folder should now exist");
    check(ctx.workspace.path === path.resolve(fresh), "the app should now be working there");
    await page.locator('[data-testid="session-rail-wrapper"]').hover();
    check((await T("workspace-name").innerText()).includes("brand new project"), "the folder's name should show");

    // The same provider is still offered there, and Settings says where everything lives.
    await T("model-picker-button").click();
    await page.locator('[data-testid="model-option-mock-mock-scripted"]').waitFor();
    await page.keyboard.press("Escape");

    // One added since the page loaded shows up just by opening the picker again.
    const addedLater = await app.inject({ method: "POST", url: "/api/providers", payload: { id: "added-later", displayName: "Added Later", baseUrl: "https://example.com/v1", modelIds: ["later-model"] } });
    check(addedLater.statusCode === 201, "adding the provider should work");
    await T("model-picker-button").click();
    await page.locator('[data-testid="model-option-added-later-later-model"]').waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+,");
    await T("global-home-path").waitFor();
    check((await T("global-home-path").innerText()).endsWith(".harness"), "Settings should show the global folder");
    check(pageErrors.length === 0, "page errors: " + pageErrors.join(" | "));
    console.log("E2E working PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E working FAIL: " + (error instanceof Error ? error.message : String(error)));
    const shot = path.join(os.tmpdir(), "vel-e2e-working-failure.png");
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
