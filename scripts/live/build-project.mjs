#!/usr/bin/env node
/**
 * LIVE: asks ONE chosen app (CLI agent or desktop app) to build a small project through the whole harness (router, agent loop,
 * harness-owned writes, verification), then checks the result with a test the app did not write. Spends that app's allowance.
 *
 *   node scripts/live/build-project.mjs --app <id> [--task website|application] [--minutes 12] [--list] [--no-brain]
 *
 * The routing brain is OpenClaw with the local model: start it first (`node scripts/stack.mjs start --no-harness`). Without it
 * the run stops, unless --no-brain asks for rule-based routing. --allow-edit lets the target app edit the temporary project
 * itself, for this run only (nothing is saved; the app's saved settings are untouched).
 *
 * --list prints the apps that can be targeted, sends nothing. Needs `npm run build`. Commands the model asks to run are denied
 * (only file edits are accepted). Result: docs/engineering/live/data/build-project/<app>-<task>.json
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = (p) => pathToFileURL(path.join(root, "packages", "server", "dist", p)).href;
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
};
const list = process.argv.includes("--list");
const target = arg("app");
const task = arg("task", "website");
const minutes = Number(arg("minutes", "12"));
if (!list && (target === null || !["website", "application"].includes(task))) {
  console.error("usage: build-project.mjs --app <id> [--task website|application] [--minutes 12] | --list");
  process.exit(2);
}

const TASKS = {
  website: {
    prompt:
      "Build a small to-do list website in this folder. Create index.html, style.css, todo.js and app.js. " +
      "todo.js is an ES module with exactly these exports: addTodo(list, text) returns a new array with {text, done:false} appended and ignores blank text; " +
      "toggleTodo(list, index) returns a new array with that item's done flipped; removeTodo(list, index) returns a new array without it. None of them changes the input array. " +
      "index.html links style.css, loads app.js with type=\"module\", and has a form with a text input and a list. app.js imports todo.js and wires the page. " +
      "Do not run any commands; just write the files.",
    check: `import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync("index.html", "utf8");
assert.match(html, /style\\.css/); assert.match(html, /app\\.js/); assert.match(html, /<form/i); assert.match(html, /<input/i);
assert.ok(fs.statSync("style.css").size > 100, "style.css is nearly empty");
assert.match(fs.readFileSync("app.js", "utf8"), /todo\\.js/);
const { addTodo, toggleTodo, removeTodo } = await import("./todo.js");
const start = [];
const one = addTodo(start, "milk"); assert.equal(start.length, 0); assert.deepEqual(one, [{ text: "milk", done: false }]);
assert.equal(addTodo(one, "   ").length, 1);
const flipped = toggleTodo(one, 0); assert.equal(flipped[0].done, true); assert.equal(one[0].done, false);
assert.equal(removeTodo(flipped, 0).length, 0); assert.equal(flipped.length, 1);
console.log("website check passed");
`,
  },
  application: {
    prompt:
      "Build a small command-line expense tracker in this folder as ES modules. Create src/expenses.js exporting: " +
      "addExpense(list, {label, amount}) returns a new array with the item appended and throws an Error if amount is not a positive number; " +
      "total(list) returns the sum of amounts; byLabel(list) returns an object mapping each label to its summed amount. " +
      "Create src/cli.js that takes arguments like `add coffee 3.5 add tea 2` and prints the total. Add a short README.md. " +
      "Do not run any commands; just write the files.",
    check: `import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const { addExpense, total, byLabel } = await import("./src/expenses.js");
const start = [];
const a = addExpense(start, { label: "coffee", amount: 3.5 }); assert.equal(start.length, 0); assert.equal(a.length, 1);
const b = addExpense(a, { label: "coffee", amount: 1.5 }); assert.equal(total(b), 5); assert.deepEqual({ ...byLabel(b) }, { coffee: 5 });
assert.throws(() => addExpense(b, { label: "x", amount: -1 }));
assert.ok(fs.existsSync("README.md"));
assert.match(execFileSync(process.execPath, ["src/cli.js", "add", "coffee", "3.5", "add", "tea", "2"], { encoding: "utf8" }), /5\\.5/);
console.log("application check passed");
`,
  },
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), "uh-build-"));
const workspace = path.join(base, "project");
const dataDir = path.join(base, "data");
fs.mkdirSync(workspace);
fs.mkdirSync(dataDir);
fs.writeFileSync(path.join(workspace, "check.mjs"), TASKS[task].check);
const packageJson = JSON.stringify({ name: "built-by-" + (target ?? "list"), type: "module", private: true, scripts: { test: "node check.mjs" } }, null, 2);
fs.writeFileSync(path.join(workspace, "package.json"), packageJson);

const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(7) + "s", ...a);
const { installQuietProcesses } = await import(dist("quiet-processes.js"));
installQuietProcesses();
const { buildApp } = await import(dist("app.js"));
const { prepareAgents } = await import(dist("routes/router.js"));
const { VERSION } = await import(pathToFileURL(path.join(root, "packages", "shared", "dist", "index.js")).href);
const { app, ctx } = buildApp({ workspaceRoot: workspace, host: "127.0.0.1", port: 47999, version: VERSION, dataDir, dbPath: path.join(dataDir, "h.db"), logger: false });
const inject = async (method, url, payload) => {
  const r = await app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
  let body = null;
  try { body = r.json(); } catch { /* not json */ }
  return { status: r.statusCode, body };
};
const finish = async (result, code) => {
  try {
    const desktop = await import(dist("router/desktop/index.js"));
    const acp = await import(dist("acp.js"));
    const brain = await import(dist("router/acp-brain.js"));
    const http = await import(dist("router/connector-streams.js"));
    await acp.closeWarmAcp().catch(() => undefined);
    await Promise.resolve(brain.closeAllBrains()).catch(() => undefined);
    await Promise.resolve(http.closeHttpServers()).catch(() => undefined);
    (await import(dist("router/opencode-server.js"))).openCodeServer.stop();
    await desktop.shutdownLaunchedDebuggables?.();
    await app.close();
  } catch (e) {
    console.error("clean-up: " + e.message);
  }
  if (result !== null) {
    const dir = path.join(root, "docs", "engineering", "live", "data", "build-project");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, target + "-" + task + ".json");
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    log("result:", result.status, "->", path.relative(root, file));
  }
  process.exit(code);
};

/** Points this run's harness at the OpenClaw Gateway the stack started; false when the brain is not answering. */
const useBrain = async () => {
  const tokenFile = path.join(root, ".openclaw-harness-state", ".gateway-token");
  if (!fs.existsSync(tokenFile)) return false;
  const put = await inject("PUT", "/api/openclaw", { enabled: true, useBrain: true, baseUrl: "http://127.0.0.1:18890", brainAgentId: "brain", timeoutMs: 30000, token: fs.readFileSync(tokenFile, "utf8").trim() });
  if (put.status !== 200) return false;
  await inject("POST", "/api/openclaw/check", {});
  const view = (await inject("GET", "/api/openclaw")).body;
  log("brain: gateway", view?.status?.health?.ok === true ? "healthy" : "NOT healthy", "| plugin reachable:", String(view?.status?.pluginReachable));
  return view?.status?.health?.ok === true;
};

let connection = null;
let connectMs = 0;
try {
  if (!list && !process.argv.includes("--no-brain") && !(await useBrain())) {
    await finish({ app: target, task, status: "brain-unavailable", error: "start it with: node scripts/stack.mjs start --no-harness", ms: Date.now() - t0 }, 1);
  }
  log("finding apps and reading their model lists (read only)…");
  // Waits for the whole preparation (the agents and every model list): `done` where it returns { usable, done }.
  const preparing = prepareAgents(ctx, () => undefined);
  await Promise.resolve(preparing.done ?? preparing).catch((e) => log("prepare:", e.message));
  if (list) {
    await inject("GET", "/api/router/desktop");
    console.log("command-line agents:", ctx.modelPool.view().agents.map((a) => a.agentId).join(", ") || "none");
    console.log("desktop apps:", ctx.desktop.view().filter((v) => v.installed).map((v) => v.id + (v.running ? " (running)" : "")).join(", ") || "none");
    await finish(null, 0);
  }
  const isDesktop = ctx.desktop.app(target) !== undefined && (process.argv.includes("--desktop") || !ctx.modelPool.view().agents.some((a) => a.agentId === target));
  if (!isDesktop) {
    const agent = ctx.modelPool.view().agents.find((a) => a.agentId === target);
    const { scannedAgents } = await import(dist("routes/router.js"));
    const scanned = scannedAgents().find((a) => a.id === target);
    if (scanned === undefined) await finish({ app: target, task, status: "not-installed", ms: Date.now() - t0 }, 1);
    log("connecting", target, "(one small test prompt per way)…");
    // Progress while connecting: each way that has been tried, as soon as the harness records it.
    let told = 0;
    const connectStarted = Date.now();
    const off = ctx.connections.onChange(() => {
      const now = ctx.connections.view().find((x) => x.agentId === target);
      if (now === undefined || now.at < connectStarted) return; // a record saved by an earlier run
      for (const x of (now?.tried ?? []).slice(told)) log("   way", x.ok ? "ok" : "failed", x.transport, Math.round(x.ms / 1000) + "s", (x.error ?? "").slice(0, 200));
      told = Math.max(told, now?.tried.length ?? 0);
    });
    const limit = Number(arg("connect-minutes", "15")) * 60_000;
    let timer;
    const inTime = await Promise.race([
      // Only this agent (connectAll would forget every other saved connection). A proof from the last hours is reused, as in the
      // app itself, with no new test prompt; --fresh proves it again.
      ctx.connections.connect({ id: scanned.id, name: scanned.name, ready: scanned.ready, version: agent?.version ?? "?" }, { force: process.argv.includes("--fresh") }).then(() => true),
      new Promise((r) => { timer = setTimeout(() => r(false), limit); }),
    ]);
    clearTimeout(timer);
    off?.();
    const c = ctx.connections.view().find((x) => x.agentId === target);
    connectMs = Date.now() - t0;
    log("connection:", c?.state ?? "unknown", c?.transport ?? "", c?.note ?? "");
    if (!inTime || c?.state !== "connected") await finish({ app: target, task, status: inTime ? "not-connected" : "connect-timed-out", connection: c ?? null, ms: Date.now() - t0 }, 1);
    connection = { transport: c.transport, way: c.way?.id ?? null, model: c.way?.model ?? null, answeredModel: c.answeredModel, tried: c.tried, connectMs };
  }
  // A desktop app is opened (hidden) and connected first: the router only offers it unconnected when its command line is not.
  if (isDesktop) {
    log("opening and connecting", target, "(one small test message)…");
    const r = await ctx.desktop.connect(target, { onStage: (x) => log("   ", x.stage, x.ok ? "ok" : "failed", Math.round(x.ms / 1000) + "s", String(x.detail).slice(0, 150)) });
    connectMs = Date.now() - t0;
    log("connection:", r.status, r.reason.slice(0, 200));
    if (!r.ok) await finish({ app: target, task, kind: "desktop", status: "not-connected", connection: r, ms: Date.now() - t0 }, 1);
  }
  if (process.argv.includes("--allow-edit")) {
    // In memory only: the user's "direct file access" setting is neither read as granted nor changed.
    ctx.modelRouter.setPolicy({ mayActDirectly: (agentId) => agentId === target });
    log("direct file access allowed for", target, "in the temporary project, this run only");
  }
  // The router may only pick the chosen app, so the result is that app's.
  const rank = ctx.modelRouter.rank.bind(ctx.modelRouter);
  ctx.modelRouter.rank = async (...a) => (await rank(...a)).filter((c) => c.key.startsWith(target + "/"));

  const created = await inject("POST", "/api/sessions", { workspacePath: workspace, title: "Build " + task + " with " + target, providerId: "router", modelId: "auto", mode: "acceptEdits" });
  if (created.status >= 300) throw new Error("session: HTTP " + created.status + " " + JSON.stringify(created.body));
  const id = created.body.id;
  const sent = await inject("POST", "/api/sessions/" + id + "/messages", { content: TASKS[task].prompt });
  if (sent.status >= 300) throw new Error("message: HTTP " + sent.status + " " + JSON.stringify(sent.body));
  let seen = 0;
  let idle = 0;
  const denied = [];
  let detail = null;
  // Live activity: when the chat showed something new while the app worked, and the longest silence between two such moments.
  const activity = { updates: 0, longestSilentMs: 0, firstMs: null };
  const sentAt = Date.now();
  let changedAt = sentAt;
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline && idle < 3) {
    await new Promise((r) => setTimeout(r, 3000));
    detail = (await inject("GET", "/api/sessions/" + id)).body;
    for (const p of detail.pendingApprovals ?? []) {
      // The one command let through is the check this script wrote, and only while package.json is still the one it wrote.
      if (String(p.input?.command ?? "").trim() === "npm test" && fs.readFileSync(path.join(workspace, "package.json"), "utf8") === packageJson) {
        await inject("POST", "/api/permissions/" + p.requestId, { decision: "allow_once" });
        continue;
      }
      denied.push(p.toolName ?? p.requestId);
      await inject("POST", "/api/permissions/" + p.requestId, { decision: "deny", feedback: "Commands are not approved in this test. Write the files only." });
    }
    const texts = detail.messages.flatMap((m) => (m.blocks ?? []).map((b) => b.text ?? "")).join("\n");
    if (texts.length > seen) {
      activity.longestSilentMs = Math.max(activity.longestSilentMs, Date.now() - changedAt);
      changedAt = Date.now();
      activity.updates++;
      activity.firstMs ??= changedAt - sentAt;
      const added = texts.slice(seen).split("\n").filter((l) => /→|✗|✓|working|thinking|research|chat|Verification|Task report/i.test(l)).slice(-4);
      for (const l of added) log("  ", l.slice(0, 170));
      seen = texts.length;
    }
    idle = detail.busy === false && (detail.queuedMessages ?? []).length === 0 ? idle + 1 : 0;
  }
  const timedOut = idle < 3;
  if (timedOut) await inject("POST", "/api/sessions/" + id + "/abort");
  const blocks = (detail?.messages ?? []).flatMap((m) => (m.role === "assistant" ? m.blocks ?? [] : []));
  const files = fs.readdirSync(workspace, { recursive: true }).map(String).filter((f) => !f.startsWith(".") && f !== "check.mjs" && f !== "package.json" && !f.includes("node_modules"));
  const check = spawnSync(process.execPath, ["check.mjs"], { cwd: workspace, encoding: "utf8", timeout: 60_000 });
  const passed = check.status === 0;
  await finish({
    app: target, task, kind: isDesktop ? "desktop" : "cli",
    brain: process.argv.includes("--no-brain") ? "off (rule-based)" : await inject("GET", "/api/openclaw").then((r) => ({ decisions: r.body?.status?.decisions, fallbacks: r.body?.status?.fallbacks })),
    status: passed ? "passed" : timedOut ? "timed-out" : files.length === 0 ? "no-files" : "check-failed",
    ms: Date.now() - t0,
    buildMs: Date.now() - sentAt,
    connection,
    activity: { ...activity, longestSilentMs: Math.max(activity.longestSilentMs, Date.now() - changedAt - 9_000) },
    files,
    check: (check.stdout + check.stderr).trim().slice(-1200),
    toolCalls: (detail?.toolCalls ?? []).map((c) => ({ name: c.tool_name ?? c.name, state: c.state })),
    deniedApprovals: denied,
    finalText: blocks.filter((b) => b.kind === "text").map((b) => b.text).join("\n").slice(-2500),
    thinking: blocks.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n").slice(-4000),
    workspace,
  }, passed ? 0 : 1);
} catch (e) {
  console.error(e.stack ?? e.message);
  await finish(list ? null : { app: target, task, status: "script-error", error: String(e.stack ?? e.message).slice(0, 2000), ms: Date.now() - t0 }, 1);
}
