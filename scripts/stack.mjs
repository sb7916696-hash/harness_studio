#!/usr/bin/env node
/**
 * Harness-Studio stack: OpenClaw Gateway (routing brain) + the harness, started, checked and stopped together.
 *
 *   npm run stack                      start everything and configure the harness
 *   npm run stack:status               what is running (ports, pids, health, brain ready, harness OpenClaw status)
 *   npm run stack:stop                 stop only the processes this script started (pid file in the state folder)
 *   npm run stack -- --no-harness      Gateway only
 *   npm run stack -- --no-harness --configure   (used by `npm start`) start the brain, then point the already-starting harness at it
 *   npm run stack -- --no-llama        do not start the BotPsy llama-server
 *   npm run stack -- --isolated <dir>  run the harness with an isolated home/data/PATH inside <dir> (for tests)
 *   npm run stack -- --dry-run         print the plan, change nothing
 *
 * The BotPsy llama-server (the config's llama-cpp provider) is started first, via openclaw-config/start-botpsy-llama-server.ps1,
 * only when that provider's baseUrl is loopback and nothing listens there; an existing listener is reused, never duplicated, and a
 * non-loopback baseUrl is never touched. Its pid is recorded, so `stop` stops it and `status` shows it.
 *
 * Environment: OPENCLAW_DIR (OpenClaw checkout), HARNESS_PORT (default 4747), VCI_CHECKPOINT (checkpoint folder).
 * The Gateway token lives in <state>/.gateway-token (random, git-ignored, never printed).
 * See docs/engineering/STACK.md.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { PLUGIN_SOURCE, resolveOpenClawDir, syncPlugin } from "./openclaw/sync-plugin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATEWAY_PORT = 18890;
const GATEWAY_URL = `http://127.0.0.1:${GATEWAY_PORT}`;
const stateDir = path.join(root, ".openclaw-harness-state");
const tokenFile = path.join(stateDir, ".gateway-token");
const configFile = path.join(stateDir, "openclaw.json");
const pidFile = path.join(stateDir, "stack.pids.json");
const templateFile = path.join(root, "openclaw-config", "openclaw.template.json5");
const serverEntry = path.join(root, "packages", "server", "dist", "start.js");
const uiDir = path.join(root, "packages", "web", "dist");
const llamaScript = path.join(root, "openclaw-config", "start-botpsy-llama-server.ps1");
const llamaPidFile = path.join(process.env.BOTPSY_LOG_DIR ?? "D:/models/botpsy-0.8b/logs", "llama-server.pid");

const argv = process.argv.slice(2);
const command = argv[0] !== undefined && !argv[0].startsWith("--") ? argv[0] : "start";
const flag = (name) => argv.includes("--" + name);
const isolatedIdx = argv.indexOf("--isolated");
const isolatedDir = isolatedIdx >= 0 ? path.resolve(argv[isolatedIdx + 1] ?? "") : null;
if (isolatedIdx >= 0 && (argv[isolatedIdx + 1] === undefined || argv[isolatedIdx + 1].startsWith("--"))) fail("--isolated needs a directory");
const dryRun = flag("dry-run");
const harnessPort = Number.parseInt(process.env.HARNESS_PORT ?? "4747", 10);
const harnessUrl = `http://127.0.0.1:${harnessPort}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fwd = (p) => p.replace(/\\/g, "/");
function say(msg) { console.log(msg); }
function fail(msg) { console.error("stack: " + msg); process.exit(1); }

// ---------- small helpers ----------
function portOpen(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * The harness API needs the token of the running server; it writes it to <data dir>/api-token on every start
 * (the isolated stack's own data folder when --isolated is used). Read fresh each time, never printed.
 */
function readHarnessApiToken() {
  const dataDir = isolatedDir !== null ? path.join(isolatedDir, "data") : (process.env.HARNESS_DATA_DIR ?? path.join(os.homedir(), ".harness", "data"));
  try { return fs.readFileSync(path.join(dataDir, "api-token"), "utf8").trim(); } catch { return ""; }
}
const harnessAuth = (url) => {
  if (!url.startsWith(harnessUrl)) return {};
  const t = readHarnessApiToken();
  return t === "" ? {} : { authorization: "Bearer " + t };
};

async function http(method, url, { headers = {}, body, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetch(url, { method, headers: { ...harnessAuth(url), ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, text, json };
  } catch (err) {
    return { status: 0, text: "", error: String(err.cause?.code ?? err.message ?? err) };
  }
}

const readToken = () => (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "");

function readPids() {
  try { return JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch { return {}; }
}
function writePids(p) { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(pidFile, JSON.stringify(p, null, 2)); }

function processInfo(pid) {
  if (!Number.isInteger(pid)) return null;
  if (process.platform === "win32") {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){$p.CommandLine}`], { encoding: "utf8", windowsHide: true });
    const line = (r.stdout ?? "").trim();
    return line === "" ? null : { commandLine: line };
  }
  const r = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
  const line = (r.stdout ?? "").trim();
  return line === "" ? null : { commandLine: line };
}

/**
 * What a recorded pid is now: "ours" only when that process is alive AND its command line still names the program recorded
 * (a pid is reused by the system; a dead or reused one was not "started by the stack"). `info` is processInfo(pid).
 */
export function pidState(entry, info) {
  if (!entry) return "none";
  if (info === null || info === undefined) return "gone";
  return typeof entry.match === "string" && entry.match !== "" && String(info.commandLine ?? "").includes(entry.match) ? "ours" : "other";
}

/** The note after "reusing the server already listening"; a stale record is removed from `pids`. */
export function ownerNote(pids, name, info) {
  const entry = pids[name];
  const state = pidState(entry, entry ? info(entry.pid) : null);
  if (state === "ours") return `(started by the stack, pid ${entry.pid})`;
  if (state === "none") return "(not started by the stack: stack:stop will leave it running)";
  delete pids[name];
  return `(recorded pid ${entry.pid} ${state === "gone" ? "is gone" : "now belongs to another program"}, so this one was not started by the stack: stack:stop will leave it running)`;
}

const GATEWAY_QUESTIONS = (() => {
  const c = (...v) => Object.fromEntries(v.map((k) => [k, k]));
  return {
    intent: { type: "choice", criteria: c("conversation", "code_explanation", "code_generation", "bug_fix", "refactor", "repository_analysis", "feature_development", "testing", "documentation", "security_review", "devops", "database", "off_scope", "unsafe_request", "permission_bypass", "unclear") },
    level: { type: "choice", criteria: c("easy", "medium", "hard", "none") },
    time: { type: "choice", criteria: c("short", "medium", "long", "none") },
    unclear: { type: "choice", criteria: c("ambiguous_request", "conflicting_instructions", "clear") },
    application: { type: "choice", criteria: c("claude-code", "codex", "none") },
  };
})();

async function gatewayHealth() {
  const r = await http("GET", GATEWAY_URL + "/health", { timeoutMs: 3000 });
  return r.status === 200 && r.json?.ok === true;
}

/** One brain probe. state: ready | starting | auth | down | error */
async function brainProbe() {
  const token = readToken();
  const r = await http("POST", GATEWAY_URL + "/tools/invoke", {
    headers: { authorization: "Bearer " + token },
    body: { tool: "decision_evaluate", agentId: "brain", args: { state: "Fix the failing login test in the auth module and explain the cause.", questions: GATEWAY_QUESTIONS } },
    timeoutMs: 90000,
  });
  if (r.status === 0) return { state: "down", detail: r.error };
  if (r.status === 400 && /startup inspection/i.test(r.text)) return { state: "starting", detail: "agent still in startup inspection" };
  if (r.status === 401 || r.status === 403) return { state: "auth", detail: "HTTP " + r.status + " (token mismatch between the running Gateway and the token file)" };
  const details = r.json?.result?.details ?? (() => { try { return JSON.parse(r.json?.result?.content?.[0]?.text ?? ""); } catch { return undefined; } })();
  if (r.status === 200 && details?.status === "unavailable") return { state: "starting", detail: "decision provider unavailable (" + (details.reason ?? "unknown") + "): the plugin is still loading" };
  if (r.status === 200 && r.json?.ok === true && details?.status === "ok") return { state: "ready", detail: "decision_evaluate ok" };
  return { state: "error", detail: "HTTP " + r.status + " " + r.text.replace(/Bearer\s+\S+/g, "Bearer [token]").slice(0, 200) };
}

// ---------- BotPsy llama-server (helpers take injected functions so they are unit-testable) ----------
/** The llama-cpp provider's baseUrl from the OpenClaw config text, as {baseUrl, host, port}, or null when absent or malformed. */
export function parseLlamaBaseUrl(configText) {
  const block = /["']?llama-cpp["']?\s*:\s*\{[^}]*?baseUrl\s*:\s*["']([^"']+)["']/s.exec(configText);
  if (block === null) return null;
  try {
    const u = new URL(block[1]);
    const port = u.port !== "" ? Number.parseInt(u.port, 10) : u.protocol === "https:" ? 443 : 80;
    return { baseUrl: block[1], host: u.hostname.replace(/^\[|\]$/g, ""), port };
  } catch { return null; }
}

export const isLoopbackHost = (host) => ["127.0.0.1", "localhost", "::1"].includes(host.toLowerCase());

/**
 * Decides and performs the llama-server step. deps: { portOpen(port), health(port), pids (object, mutated), info(pid) -> {commandLine}|null, runScript(port) -> pid|null, writePids(), sleep(ms), say(msg) }.
 * Returns "skipped" | "reused" | "waited" | "started".
 */
export async function ensureLlama(llama, deps) {
  if (llama === null) { deps.say("llama:   no llama-cpp provider in the config; skipped"); return "skipped"; }
  if (!isLoopbackHost(llama.host)) { deps.say(`llama:   provider is not loopback (${llama.host}); not started, not touched`); return "skipped"; }
  if (await deps.portOpen(llama.port)) {
    const had = deps.pids.llama !== undefined;
    deps.say(`llama:   reusing the server already listening on ${llama.port} ` + ownerNote(deps.pids, "llama", deps.info));
    if (had && deps.pids.llama === undefined) deps.writePids();
    return "reused";
  }
  if (deps.pids.llama && pidState(deps.pids.llama, deps.info(deps.pids.llama.pid)) === "ours") {
    // Started by an earlier run and still loading the model: wait for it, never start a second one.
    for (let i = 0; i < 60 && !(await deps.health(llama.port)); i++) await deps.sleep(1000);
    deps.say(`llama:   waited for the stack's own server (pid ${deps.pids.llama.pid}) on ${llama.port}`);
    return "waited";
  }
  const pid = await deps.runScript(llama.port);
  if (pid === null) throw new Error("the llama-server start script did not report a pid");
  deps.pids.llama = { pid, port: llama.port, startedAt: new Date().toISOString(), match: "llama-server" };
  deps.writePids();
  deps.say(`llama:   started (pid ${pid}) on ${llama.port}, /health ok`);
  return "started";
}

function llamaFromConfig() {
  const file = fs.existsSync(configFile) ? configFile : templateFile;
  try { return parseLlamaBaseUrl(fs.readFileSync(file, "utf8")); } catch { return null; }
}

async function startLlama() {
  if (flag("no-llama")) { say("llama:   skipped (--no-llama)"); return; }
  if (process.platform !== "win32") { say("llama:   start script is PowerShell only; skipped on this platform"); return; }
  const pids = readPids();
  await ensureLlama(llamaFromConfig(), {
    portOpen: (p) => portOpen(p),
    health: async (p) => (await http("GET", `http://127.0.0.1:${p}/health`, { timeoutMs: 2000 })).status === 200,
    pids,
    info: processInfo,
    writePids: () => writePids(pids),
    sleep,
    say,
    runScript: async (port) => {
      // The script waits for /health itself (up to 60 s) and writes the pid file; exit code is non-zero if it never became healthy.
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", llamaScript, "-Port", String(port)], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
      if (r.status !== 0) fail("llama-server start script failed: " + ((r.stderr || r.stdout) ?? "").trim().slice(0, 300));
      const pid = Number.parseInt(fs.readFileSync(llamaPidFile, "utf8").trim(), 10);
      return Number.isInteger(pid) ? pid : null;
    },
  });
}

// ---------- steps ----------
function ensureToken() {
  if (fs.existsSync(tokenFile) && readToken() !== "") { say("token:   exists (" + fwd(tokenFile) + "), not printed"); return; }
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  say("token:   created a random token in " + fwd(tokenFile) + " (not printed)");
}

function ensureConfig(openclawDir) {
  if (fs.existsSync(configFile)) { say("config:  kept existing " + fwd(configFile) + " (never overwritten)"); return; }
  const checkpoint = fwd(process.env.VCI_CHECKPOINT ?? path.join(root, "vci_brain", "artifacts", "runs", "kaggle-c", "runs", "vci-s-ctl", "best"));
  if (!fs.existsSync(checkpoint)) say("config:  WARNING checkpoint folder not found: " + checkpoint + " (set VCI_CHECKPOINT or edit the config)");
  const text = fs.readFileSync(templateFile, "utf8")
    .replaceAll("{{OPENCLAW_DIR}}", fwd(openclawDir))
    .replaceAll("{{HARNESS_DIR}}", fwd(root))
    .replaceAll("{{STATE_DIR}}", fwd(stateDir))
    .replaceAll("{{CHECKPOINT}}", checkpoint);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(configFile, text);
  say("config:  generated " + fwd(configFile) + " from openclaw-config/openclaw.template.json5");
}

function spawnDetached(exe, args, { cwd, env, outLog, errLog }) {
  fs.mkdirSync(path.dirname(outLog), { recursive: true });
  const out = fs.openSync(outLog, "a");
  const err = fs.openSync(errLog, "a");
  const child = spawn(exe, args, { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", out, err] });
  child.on("error", (e) => console.error("stack: spawn failed: " + e.message));
  child.unref();
  fs.closeSync(out);
  fs.closeSync(err);
  return child.pid;
}

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));

async function startGateway(openclawDir) {
  const pids = readPids();
  if (await portOpen(GATEWAY_PORT)) {
    if (!(await gatewayHealth())) fail(`port ${GATEWAY_PORT} is in use but /health does not answer ok; free the port or stop what uses it.`);
    const had = pids.gateway !== undefined;
    say(`gateway: reusing the Gateway already listening on ${GATEWAY_PORT} (/health ok) ` + ownerNote(pids, "gateway", processInfo));
    if (had && pids.gateway === undefined) writePids(pids);
    return;
  }
  const env = { ...cleanEnv(), OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configFile, OPENCLAW_GATEWAY_TOKEN: readToken() };
  const pid = spawnDetached(process.execPath, ["openclaw.mjs", "gateway", "run", "--port", String(GATEWAY_PORT), "--bind", "loopback", "--auth", "token"], {
    cwd: openclawDir, env, outLog: path.join(stateDir, "gateway.out.log"), errLog: path.join(stateDir, "gateway.err.log"),
  });
  pids.gateway = { pid, port: GATEWAY_PORT, startedAt: new Date().toISOString(), match: "openclaw.mjs" };
  writePids(pids);
  say(`gateway: started (pid ${pid}); logs ${fwd(path.join(stateDir, "gateway.out.log"))} / gateway.err.log`);
}

// A cold Gateway is slow: on a laptop-sized machine the first /health answer has been seen at 169 s and a full
// boot with the brain agent at ~10 min (it binds HTTP, then loads plugins, then starts the brain agent). The
// waits below are generous and can be changed with HARNESS_GATEWAY_WAIT_MS / HARNESS_BRAIN_WAIT_MS.
const GATEWAY_WAIT_MS = Number(process.env.HARNESS_GATEWAY_WAIT_MS) > 0 ? Number(process.env.HARNESS_GATEWAY_WAIT_MS) : 15 * 60_000;
const BRAIN_WAIT_MS = Number(process.env.HARNESS_BRAIN_WAIT_MS) > 0 ? Number(process.env.HARNESS_BRAIN_WAIT_MS) : 12 * 60_000;
const mins = (ms) => Math.round(ms / 60_000);

async function waitGatewayReady() {
  const t0 = Date.now();
  const elapsed = () => Math.round((Date.now() - t0) / 1000) + " s";
  let pause = 1000;
  say(`wait:    Gateway /health (up to ${mins(GATEWAY_WAIT_MS)} min on a cold start)`);
  while (!(await gatewayHealth())) {
    if (Date.now() - t0 > GATEWAY_WAIT_MS) fail(`the Gateway did not answer /health within ${mins(GATEWAY_WAIT_MS)} minutes; see gateway.err.log in ` + fwd(stateDir) + " (set HARNESS_GATEWAY_WAIT_MS to wait longer)");
    say(`         ...not healthy yet (${elapsed()})`);
    await sleep(pause); pause = Math.min(pause * 1.5, 5000);
  }
  say(`wait:    Gateway healthy after ${elapsed()}; waiting for the brain agent (up to ${mins(BRAIN_WAIT_MS)} min; it answers 400 "startup inspection" while it starts)`);
  const t1 = Date.now();
  pause = 2000;
  for (;;) {
    const p = await brainProbe();
    const s = Math.round((Date.now() - t1) / 1000);
    if (p.state === "ready") { say(`wait:    brain agent ready after ${s} s`); return; }
    if (p.state === "auth") fail("brain probe: " + p.detail + ". Stop the Gateway on the port or restore its token file.");
    if (Date.now() - t1 > BRAIN_WAIT_MS) fail(`the brain agent was not ready within ${mins(BRAIN_WAIT_MS)} minutes (last: ${p.state}: ${p.detail}); the harness still routes with rules and your provider key (set HARNESS_BRAIN_WAIT_MS to wait longer)`);
    say(`         ...brain ${p.state} (${s} s): ${p.detail}`);
    await sleep(pause); pause = Math.min(pause * 1.5, 10_000);
  }
}

function buildIfNeeded() {
  if (fs.existsSync(serverEntry) && fs.existsSync(path.join(uiDir, "index.html"))) return;
  say("build:   missing build output; running npm run build");
  const r = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32", windowsHide: true });
  if (r.status !== 0) fail("build failed");
}

function harnessLaunch() {
  const args = [serverEntry, "--port", String(harnessPort), "--ui-dir", uiDir];
  const env = { ...cleanEnv(), HARNESS_NO_OPEN: "1" };
  let cwd = root;
  let workspace = root;
  if (isolatedDir !== null) {
    const home = path.join(isolatedDir, "home");
    const appdata = path.join(isolatedDir, "appdata");
    workspace = path.join(isolatedDir, "ws");
    Object.assign(env, {
      USERPROFILE: home, HOME: home, APPDATA: appdata, LOCALAPPDATA: appdata,
      PATH: process.platform === "win32" ? `C:\\Windows\\System32;C:\\Windows;${path.dirname(process.execPath)}` : `/usr/bin:/bin:${path.dirname(process.execPath)}`,
    });
    // The passphrase goes in the environment, never on the command line (security plan F6).
    env.HARNESS_VAULT_PASSPHRASE = "stack-isolated-test";
    args.push("--data-dir", path.join(isolatedDir, "data"));
    cwd = isolatedDir;
  }
  args.push(workspace);
  return { args, env, cwd, workspace };
}

async function startHarness() {
  const pids = readPids();
  if (await portOpen(harnessPort)) {
    const r = await http("GET", harnessUrl + "/api/openclaw", { timeoutMs: 3000 });
    if (r.status !== 200) fail(`port ${harnessPort} is in use but is not the harness (/api/openclaw HTTP ${r.status}).`);
    const had = pids.harness !== undefined;
    say(`harness: reusing the harness already listening on ${harnessPort} ` + ownerNote(pids, "harness", processInfo));
    if (had && pids.harness === undefined) writePids(pids);
    return;
  }
  buildIfNeeded();
  const l = harnessLaunch();
  for (const d of isolatedDir !== null ? ["home", "appdata", "data", "ws"] : []) fs.mkdirSync(path.join(isolatedDir, d), { recursive: true });
  const outLog = path.join(isolatedDir ?? stateDir, "harness.out.log");
  const errLog = path.join(isolatedDir ?? stateDir, "harness.err.log");
  const pid = spawnDetached(process.execPath, l.args, { cwd: l.cwd, env: l.env, outLog, errLog });
  pids.harness = { pid, port: harnessPort, startedAt: new Date().toISOString(), match: "start.js", isolated: isolatedDir !== null };
  writePids(pids);
  say(`harness: started (pid ${pid}) on ${harnessUrl}${isolatedDir !== null ? " [isolated: " + fwd(isolatedDir) + "]" : ""}; logs ${fwd(outLog)}`);
  const t0 = Date.now();
  while ((await http("GET", harnessUrl + "/api/openclaw", { timeoutMs: 3000 })).status !== 200) {
    if (Date.now() - t0 > 90_000) fail("the harness did not answer within 90 s; see " + fwd(errLog));
    await sleep(1000);
  }
  say(`harness: answering after ${Math.round((Date.now() - t0) / 1000)} s`);
}

async function configureHarness() {
  const token = readToken();
  for (let i = 0; i < 15; i++) {
    if (readHarnessApiToken() !== "") break;
    await sleep(1000);
  }
  const put = await http("PUT", harnessUrl + "/api/openclaw", { body: { enabled: true, useBrain: true, baseUrl: GATEWAY_URL, brainAgentId: "brain", timeoutMs: 30000, token }, timeoutMs: 15000 });
  if (put.status !== 200) {
    say(`harness: WARNING PUT /api/openclaw answered HTTP ${put.status}: ${put.text.slice(0, 200)} (continuing with rule-based routing)`);
    return;
  }
  say("harness: OpenClaw settings saved (enabled, brain on, " + GATEWAY_URL + ", agent brain, 30000 ms, token stored in the vault)");
  // No JSON content-type and no body: the server's JSON parser rejects an empty JSON body.
  const check = await fetch(harnessUrl + "/api/openclaw/check", { method: "POST", headers: harnessAuth(harnessUrl), signal: AbortSignal.timeout(90_000) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => undefined) })).catch((e) => ({ status: 0, error: String(e) }));
  if (check.status !== 200) say("harness: WARNING POST /api/openclaw/check answered " + (check.status || check.error));
}

/**
 * `npm start` runs the harness itself and calls this script for the brain only. Once the harness answers, point it at the Gateway:
 * everything on a first run, only the (current) token when it is already on. A brain the user switched off stays off.
 */
async function configureRunningHarness() {
  const t0 = Date.now();
  let view = null;
  while ((view = await harnessOpenClaw()) === null) {
    if (Date.now() - t0 > 120_000) { say("harness: WARNING not answering on " + harnessUrl + "; the brain runs, but the harness was not configured"); return; }
    await sleep(1000);
  }
  if (view.status?.tokenConfigured !== true) { await configureHarness(); return; }
  if (view.settings?.enabled !== true || view.settings?.useBrain !== true) { say("harness: the brain is switched off in Settings; left off"); return; }
  const put = await http("PUT", harnessUrl + "/api/openclaw", { body: { token: readToken() }, timeoutMs: 15000 });
  if (put.status !== 200) say("harness: WARNING could not update the Gateway token (HTTP " + put.status + ")");
  const check = await fetch(harnessUrl + "/api/openclaw/check", { method: "POST", headers: harnessAuth(harnessUrl), signal: AbortSignal.timeout(90_000) }).then((r) => r.status).catch(() => 0);
  say(check === 200 ? "harness: connected to the brain" : "harness: WARNING the brain check answered " + check);
}

async function harnessOpenClaw() {
  const r = await http("GET", harnessUrl + "/api/openclaw", { timeoutMs: 4000 });
  return r.status === 200 ? r.json : null;
}

async function status() {
  const pids = readPids();
  const rows = [];
  const gw = await portOpen(GATEWAY_PORT);
  const gwHealth = gw && (await gatewayHealth());
  const brain = gwHealth ? await brainProbe() : { state: "n/a", detail: "" };
  const alive = (e) => ({ ours: "alive", gone: "gone", other: "another program", none: "not started by the stack" })[pidState(e, e ? processInfo(e.pid) : null)];
  const llama = llamaFromConfig();
  if (llama !== null && isLoopbackHost(llama.host)) {
    const lOn = await portOpen(llama.port);
    const lHealth = lOn && (await http("GET", `http://127.0.0.1:${llama.port}/health`, { timeoutMs: 2000 })).status === 200;
    rows.push(["Llama server", `port ${llama.port}`, lOn ? "listening" : "closed", "pid " + (pids.llama?.pid ?? "-") + " (" + alive(pids.llama) + ")", "health " + (lHealth ? "ok" : "no")]);
  }
  rows.push(["Gateway", `port ${GATEWAY_PORT}`, gw ? "listening" : "closed", "pid " + (pids.gateway?.pid ?? "-") + " (" + alive(pids.gateway) + ")", "health " + (gwHealth ? "ok" : "no")]);
  rows.push(["Brain agent", "agent brain", brain.state === "ready" ? "ready" : brain.state, "", brain.detail]);
  const hOn = await portOpen(harnessPort);
  const oc = hOn ? await harnessOpenClaw() : null;
  rows.push(["Harness", `port ${harnessPort}`, hOn ? "listening" : "closed", "pid " + (pids.harness?.pid ?? "-") + " (" + alive(pids.harness) + ")", oc ? "" : hOn ? "no /api/openclaw answer" : ""]);
  if (oc) {
    const s = oc.status, st = oc.settings;
    rows.push(["Harness OpenClaw", "", st.enabled && st.useBrain ? "enabled, brain on" : "off", `token ${s.tokenConfigured ? "stored" : "missing"}`,
      `warm-up ${s.warmUp ? s.warmUp.state : "none"}; plugin ${s.pluginReachable === null ? "unchecked" : s.pluginReachable ? "reachable" : "NOT reachable"}; health ${s.health ? (s.health.ok ? "ok" : "fail") : "unchecked"}; decisions ${s.decisions}, fallbacks ${s.fallbacks}`]);
  }
  say("");
  const w = [0, 1, 2, 3].map((i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) say(r.map((c, i) => (i < 4 ? c.padEnd(w[i]) : c)).join("  ").trimEnd());
  say("");
  return { gwHealth, brain, oc };
}

async function stop() {
  const pids = readPids();
  const names = Object.keys(pids);
  if (names.length === 0) { say("stop:    nothing recorded in " + fwd(pidFile) + "; nothing to stop (processes the stack did not start are never touched)."); return; }
  for (const name of names) {
    const e = pids[name];
    const info = processInfo(e.pid);
    if (info === null) { say(`stop:    ${name} pid ${e.pid} is already gone`); delete pids[name]; continue; }
    if (!info.commandLine.includes(e.match)) { say(`stop:    ${name} pid ${e.pid} now belongs to another program (${info.commandLine.slice(0, 80)}); NOT killing it`); delete pids[name]; continue; }
    if (dryRun) { say(`stop:    would stop ${name} pid ${e.pid}`); continue; }
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(e.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else { try { process.kill(e.pid, "SIGTERM"); } catch { /* gone */ } }
    for (let i = 0; i < 20 && processInfo(e.pid) !== null; i++) await sleep(250);
    say(`stop:    ${name} pid ${e.pid} ${processInfo(e.pid) === null ? "stopped" : "STILL RUNNING"}`);
    delete pids[name];
  }
  if (!dryRun) { if (Object.keys(pids).length === 0) fs.rmSync(pidFile, { force: true }); else writePids(pids); }
}

function plan(openclawDir) {
  const l = harnessLaunch();
  say("stack plan (dry run, nothing is changed):");
  say("  state folder:   " + fwd(stateDir) + (fs.existsSync(stateDir) ? "" : " (will be created)"));
  say("  token:          " + (readToken() !== "" ? "exists, kept" : "will be created (random, not printed)") + " at " + fwd(tokenFile));
  say("  plugin sync:    " + fwd(PLUGIN_SOURCE) + " -> " + fwd(path.join(openclawDir, "extensions", "vci-router")) + " (node_modules kept, hashes verified)");
  say("  gateway config: " + (fs.existsSync(configFile) ? "exists, kept, never overwritten" : "will be generated from openclaw-config/openclaw.template.json5") + " at " + fwd(configFile));
  const ll = llamaFromConfig();
  say("  llama-server:   " + (flag("no-llama") ? "skipped (--no-llama)" : ll === null ? "no llama-cpp provider in the config" : !isLoopbackHost(ll.host) ? `provider ${ll.host} is not loopback: never started or touched` : `first, if nothing listens on ${ll.port}: powershell -File ${fwd(path.relative(root, llamaScript))} -Port ${ll.port} (waits /health, pid recorded; reused if already up)`));
  say(`  gateway:        in ${fwd(openclawDir)}: node openclaw.mjs gateway run --port ${GATEWAY_PORT} --bind loopback --auth token`);
  say("                  env OPENCLAW_STATE_DIR, OPENCLAW_CONFIG_PATH, OPENCLAW_GATEWAY_TOKEN; detached; logs gateway.out.log / gateway.err.log; reused if /health already answers");
  say("  wait:           /health, then decision_evaluate for agent brain (backoff, up to 3 min)");
  if (flag("no-harness")) say("  harness:        skipped (--no-harness)");
  else {
    say(`  harness:        node ${fwd(path.relative(root, l.args[0]))} ${l.args.slice(1).map(fwd).join(" ")}`);
    if (isolatedDir !== null) say(`                  isolated: HOME/USERPROFILE=${fwd(path.join(isolatedDir, "home"))}, PATH=system folders + node only, HARNESS_NO_OPEN=1`);
    say(`  configure:      PUT ${harnessUrl}/api/openclaw {enabled, useBrain, baseUrl ${GATEWAY_URL}, brainAgentId brain, timeoutMs 30000, token from file}, then POST /api/openclaw/check`);
  }
  say("  stop later:     npm run stack:stop (only pids recorded in " + fwd(pidFile) + ")");
}

export const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
// ---------- main ----------
const openclawDir = resolveOpenClawDir();
if (command === "stop") await stop();
else if (command === "status") { await status(); }
else if (command === "start") {
  if (dryRun) plan(openclawDir);
  else {
    if (!fs.existsSync(path.join(openclawDir, "openclaw.mjs"))) fail("no OpenClaw checkout at " + openclawDir + " (set OPENCLAW_DIR)");
    ensureToken();
    syncPlugin(openclawDir, (m) => say("plugin:  " + m));
    ensureConfig(openclawDir);
    await startLlama();
    await startGateway(openclawDir);
    await waitGatewayReady();
    if (!flag("no-harness")) {
      await startHarness();
      await configureHarness();
    } else if (flag("configure")) await configureRunningHarness();
    const s = await status();
    if (!s.gwHealth || s.brain.state !== "ready") process.exit(1);
  }
} else fail(`unknown command "${command}" (use start, status or stop)`);
}
