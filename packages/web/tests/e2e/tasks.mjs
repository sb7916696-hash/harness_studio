#!/usr/bin/env node
/**
 * Browser test of Settings -> Routing -> Tasks on the built UI served by the real server.
 * Tasks are seeded the real way: a task-state.json (TaskStore's persistence format) is written into the server's temp data dir before
 * the server starts, so GET /api/tasks and /api/tasks/:id are the real routes. A record saved as RUNNING has no live execution after a
 * restart, so the real server must show it as INTERRUPTED. A second phase answers GET /api/tasks with a RUNNING row to check the UI never
 * paints RUNNING (or anything but COMPLETED) green. Checks statuses, newest-first order, the detail section, no sideways overflow at
 * the drawer width and 390 px, axe, no page errors. Needs `npm run build -w @harness-studio/web`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const axeSource = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf-8");
const shots = path.join(os.tmpdir(), "vel-e2e-tasks-shots");

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  if (!condition) throw new Error(message);
}
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const now = Date.now();
const STATUSES = ["PLANNED", "RUNNING", "CHECKPOINTED", "SUSPENDED", "AWAITING_APPROVAL", "INTERRUPTED", "VERIFYING", "NEEDS_REVIEW", "COMPLETED", "FAILED", "CANCELLED"];
const record = (i, status, over = {}) => ({
  schema: 1, taskId: "task_" + String(i).padStart(2, "0"), workspace: "/tmp/ws", request: "Request number " + i + " (" + status + ")",
  objective: "obj " + i, complexity: i % 2 === 0 ? "hard" : "easy", status, createdAt: now - (STATUSES.length - i) * 60_000, updatedAt: now - (STATUSES.length - i) * 60_000,
  attempts: [], events: [{ id: "created:" + i, at: now - 60_000, type: "created", attemptId: null, detail: {} }], completed: [], remaining: [], fileChanges: [], tests: [], fallbacks: [],
  finalVerification: null, note: null, ...over,
});
const attempt = (n, over = {}) => ({
  attemptId: "att_" + n, idempotencyKey: "k" + n, executionId: "ex" + n, app: "codex-cli", provider: "openai", model: "gpt-x", effort: "high", sessionId: null,
  connectionMethod: "cli", quota: [], promptVersion: "1", promptHash: "h", state: "FAILED", startedAt: now - 50_000, endedAt: now - 40_000,
  failure: { scope: "quota", reason: "rate limit hit" }, leaseFence: 1, ...over,
});
const rich = record(8, "COMPLETED", {
  attempts: [attempt(1), attempt(2, { app: "gemini-cli", provider: "google", model: null, effort: null, state: "COMPLETED", failure: null })],
  fallbacks: [{ at: now - 45_000, fromAttempt: "att_1", tier: "same-level", from: "codex-cli/gpt-x", to: "gemini-cli/default", reason: "quota exhausted", continuityHash: null }],
  completed: ["wrote the parser"], remaining: ["docs"],
  fileChanges: [{ path: "src/parser.ts", status: "created" }, { path: "src/old.ts", status: "deleted" }],
  tests: [{ command: "npm test", result: "passed", at: now - 30_000 }],
  finalVerification: { status: "pass", command: "npm test", detail: "all green", at: now - 29_000 },
  events: [{ id: "created:8", at: now - 60_000, type: "created", attemptId: null, detail: {} }, { id: "e2", at: now - 45_000, type: "fallback", attemptId: "att_1", detail: { to: "gemini-cli" } }],
});
const tasks = STATUSES.map((s, i) => record(i, s, s === "SUSPENDED" ? { note: "waiting for the sign-in to be fixed" } : s === "AWAITING_APPROVAL" ? { note: "a destructive command needs your approval" } : {}));
tasks[8] = rich;

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-tasks-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(home, "task-state.json"), JSON.stringify({ version: 1, tasks, leases: [], fence: 0 }));
  const PORT = await freePort();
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
  const openTab = async () => {
    await page.reload();
    await id("app-shell").waitFor();
    await page.getByRole("button", { name: /^settings/i }).first().click();
    await id("settings-drawer").waitFor();
    await id("settings-tab-router").click();
    await id("routing-tab-tasks").click();
    await id("routing-tasks").waitFor();
  };
  const axe = async () => {
    await page.evaluate(axeSource);
    return page.evaluate(async () => {
      const res = await window.axe.run('[data-testid="settings-drawer"]', { resultTypes: ["violations"] });
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id + " (" + v.nodes.length + "): " + v.nodes[0].target);
    });
  };

  try {
    await page.goto("http://127.0.0.1:" + PORT + "/");
    await openTab();
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="task-row"]').length === n, STATUSES.length);
    const rows = id("task-row");

    // newest first: task_10 (CANCELLED) is the newest
    const first = await text(rows.nth(0));
    check(/Request number 10/.test(first), "newest task must be first: " + first);
    const last = await text(rows.nth(STATUSES.length - 1));
    check(/Request number 0 /.test(last), "oldest task must be last: " + last);

    // statuses from the REAL server: RUNNING persisted with no live execution is INTERRUPTED, never RUNNING
    const byRequest = async (n) => rows.filter({ hasText: "Request number " + n + " (" }).first();
    check((await (await byRequest(1)).getAttribute("data-status")) === "INTERRUPTED", "persisted RUNNING must display INTERRUPTED");
    check((await (await byRequest(6)).getAttribute("data-status")) === "INTERRUPTED", "persisted VERIFYING must display INTERRUPTED");
    check((await rows.locator('[data-status="RUNNING"]').count()) === 0 && (await page.locator('[data-testid="task-row"][data-status="RUNNING"]').count()) === 0, "no task may show RUNNING without a live execution");
    for (const [n, want] of [[0, "PLANNED"], [2, "CHECKPOINTED"], [3, "SUSPENDED"], [4, "AWAITING_APPROVAL"], [7, "NEEDS_REVIEW"], [8, "COMPLETED"], [9, "FAILED"], [10, "CANCELLED"]]) {
      check((await (await byRequest(n)).getAttribute("data-status")) === want, "status of task " + n + " should be " + want);
    }

    // honest colours: only COMPLETED uses the green (ok) tone
    const greenStatuses = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="task-row"]')].filter((r) => r.querySelector('[data-testid="task-status"]').className.includes("text-ok")).map((r) => r.getAttribute("data-status")),
    );
    check(greenStatuses.length === 1 && greenStatuses[0] === "COMPLETED", "only COMPLETED may be green: " + greenStatuses.join(","));

    // row content
    const completedRow = await byRequest(8);
    const ct = (await completedRow.innerText()).replace(/\s+/g, " ");
    check(/2 attempts/.test(ct) && /1 fallback\b/.test(ct) && /verification: pass/.test(ct) && /hard/i.test(ct), "completed row summary: " + ct);
    check(/verification: none/.test(await text(await byRequest(0))), "unverified task shows verification none");

    // detail
    await completedRow.click();
    await id("task-detail").waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-attempt"]').length === 2);
    check(/Request number 8/.test(await text(id("task-detail-request"))), "detail request");
    const att = await text(id("task-attempt").nth(0));
    check(/FAILED/.test(att) && /codex-cli/.test(att) && /openai/.test(att) && /gpt-x/.test(att) && /effort high/.test(att) && /via cli/.test(att) && /quota: rate limit hit/.test(att), "attempt row: " + att);
    const att2 = await text(id("task-attempt").nth(1));
    check(/COMPLETED/.test(att2) && /default model/.test(att2) && /effort default/.test(att2), "attempt 2: " + att2);
    const fb = await text(id("task-fallback"));
    check(/codex-cli\/gpt-x → gemini-cli\/default/.test(fb) && /same-level/i.test(fb) && /quota exhausted/.test(fb), "fallback: " + fb);
    check(/wrote the parser/.test(await text(id("task-work"))) && /docs/.test(await text(id("task-work"))), "completed/remaining");
    check((await id("task-file").count()) === 2 && /created src\/parser\.ts/.test(await text(id("task-file").nth(0))), "file changes");
    check(/passed/i.test(await text(id("task-test"))) && /npm test/.test(await text(id("task-test"))), "tests");
    check(/pass/i.test(await text(id("task-verification"))) && /all green/.test(await text(id("task-verification"))), "final verification");
    check((await id("task-event").count()) === 2 && /fallback/.test(await text(id("task-event").nth(1))), "events timeline");
    check((await id("task-note").count()) === 0, "completed task has no note");
    check((await overflowing()).length === 0, "overflow at drawer width: " + (await overflowing()).join("; "));
    await id("routing-tasks").screenshot({ path: path.join(shots, "tasks-desktop.png") });
    const v1 = await axe();
    check(v1.length === 0, "accessibility problems: " + v1.join("; "));

    // note for suspended / awaiting approval
    await id("task-detail-close").click();
    await (await byRequest(4)).click();
    await id("task-note").waitFor();
    check(/destructive command needs your approval/.test(await text(id("task-note"))), "awaiting approval note");

    // actions: Approve / Resume / Cancel (real routes of the real server). Buttons follow the status.
    check((await id("task-approval-request").count()) === 1 && (await id("task-approve").count()) === 1 && (await id("task-cancel").count()) === 1 && (await id("task-resume").count()) === 0, "AWAITING_APPROVAL shows the approval request, Approve and Cancel (no Resume around the approval)");
    // the real server refuses approving a task that has no session to continue in, and the UI shows that reason (no fake success)
    await id("task-approve").click();
    await id("task-action-result").waitFor();
    check((await id("task-action-result").getAttribute("data-ok")) === "false" && /no session/.test(await text(id("task-action-result"))), "approve refusal shown: " + (await text(id("task-action-result"))));
    await id("task-detail-close").click();
    await (await byRequest(3)).click();
    await id("task-actions").waitFor();
    check((await id("task-resume").count()) === 1 && (await id("task-approve").count()) === 0 && (await id("task-approval-request").count()) === 0, "SUSPENDED shows Resume and Cancel, no Approve");
    await id("task-resume").click();
    await id("task-action-result").waitFor();
    check((await id("task-action-result").getAttribute("data-ok")) === "false", "resume without a session is refused with a reason");
    // cancel works on the real route and the status changes
    await id("task-cancel").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="task-action-result"]')?.getAttribute("data-ok") === "true");
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="task-row"]')].some((r) => /Request number 3 /.test(r.textContent) && r.getAttribute("data-status") === "CANCELLED"));
    check((await id("task-cancel").count()) === 0 && (await id("task-resume").count()) === 0, "a cancelled task offers no actions");
    await id("task-detail-close").click();
    await (await byRequest(8)).click();
    await id("task-detail").waitFor();
    check((await id("task-actions").count()) === 0, "a completed task offers no actions");

    // empty state is honest
    // 390 px
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(400);
    check((await overflowing()).length === 0, "overflow at 390px: " + (await overflowing()).join("; "));
    await id("task-detail").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "tasks-390.png") });
    await page.setViewportSize({ width: 1280, height: 860 });

    // phase 2: a live RUNNING task (API answers RUNNING) is shown as running, accent, never green or completed
    await page.route("**/api/tasks?*", (route) =>
      route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ tasks: [{ taskId: "live_1", workspace: "/w", request: "A task still being worked on", complexity: "hard", status: "RUNNING", createdAt: now, updatedAt: now, attempts: 1, fallbacks: 0, verification: null, note: null }] }),
      }),
    );
    await openTab();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-row"]').length === 1);
    const live = id("task-row").first();
    const lt = await text(live);
    check(/RUNNING/.test(lt) && !/COMPLETED/.test(lt) && /verification: none/.test(lt), "running row: " + lt);
    const cls = await live.locator('[data-testid="task-status"]').getAttribute("class");
    check(!cls.includes("text-ok") && !cls.includes("border-ok") && cls.includes("text-accent"), "RUNNING must not be green: " + cls);

    check(pageErrors.length === 0, "uncaught page errors: " + pageErrors.join("; "));
    console.log("screenshots in " + shots);
    console.log("E2E tasks PASS: " + assertions + " assertions");
  } catch (error) {
    failed = true;
    console.error("E2E tasks FAIL: " + (error instanceof Error ? error.message : String(error)));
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
