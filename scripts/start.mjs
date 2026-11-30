#!/usr/bin/env node
/**
 * One-command launcher (Phase 9 gate).
 *
 * `npm start` builds only when an output is missing, then runs the server with
 * the built UI mounted at `/` and opens the default browser. The workspace is
 * the directory `npm start` was invoked from, unless HARNESS_WORKSPACE points
 * somewhere else.
 *
 * Environment:
 *   HARNESS_PORT=4747      override the port
 *   HARNESS_WORKSPACE=dir  workspace the agent operates on
 *   HARNESS_NO_OPEN=1      do not launch a browser
 *   HARNESS_NO_BRAIN=1     do not start the local brain (model server + OpenClaw Gateway); routing is then rule based
 *
 * The brain starts next to the server, hidden, and is stopped again when the server ends (only what this launch started).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "server", "dist", "start.js");
const uiDir = path.join(root, "packages", "web", "dist");
const uiIndex = path.join(uiDir, "index.html");

function buildIfNeeded() {
  const missing = [];
  if (!fs.existsSync(serverEntry)) missing.push(path.relative(root, serverEntry));
  if (!fs.existsSync(uiIndex)) missing.push(path.relative(root, uiIndex));
  if (missing.length === 0) return;

  console.log(`THE-VEL: missing build output (${missing.join(", ")}); running npm run build…`);
  // Node refuses to launch a .cmd file, which is what npm is on Windows, without a shell.
  const result = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32", windowsHide: true });
  if (result.error) {
    console.error(`THE-VEL: build failed: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error("THE-VEL: build failed; fix the errors above and retry `npm start`.");
    process.exit(result.status ?? 1);
  }
  if (!fs.existsSync(serverEntry) || !fs.existsSync(uiIndex)) {
    console.error("THE-VEL: build finished but expected outputs are still missing.");
    process.exit(1);
  }
}

buildIfNeeded();

const port = process.env.HARNESS_PORT ?? "4747";
// Do not pass --open directly to serverEntry; start.mjs will open the browser once fully connected.
const shouldOpenBrowser = process.env.HARNESS_NO_OPEN !== "1";
const args = [serverEntry, "--port", port, "--ui-dir", uiDir, "--no-open"];
if (process.env.HARNESS_WORKSPACE) args.push(path.resolve(process.env.HARNESS_WORKSPACE));

// npm's own settings for this launch mustn't reach the projects the agent works on.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

function openBrowser(url) {
  if (!shouldOpenBrowser) return;
  try {
    const [command, bArgs] =
      process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    spawn(command, bArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {}
}

// `npm run start:background` (or --background): no console window at all. The server runs on its
// own, writes to ~/.harness/data/logs/server.log, and this launcher exits at once.
if (process.argv.includes("--background")) {
  const logDir = path.join(process.env.USERPROFILE ?? process.env.HOME ?? root, ".harness", "data", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  if (process.platform === "win32") {
    // A hidden console of its own (see scripts/run-hidden.vbs): with no console at all, every
    // console program an agent starts would open a window that flashes up and closes.
    const q = (s) => '"' + s + '"';
    const line = [process.execPath, ...args].map(q).join(" ");
    const cmd = `cmd.exe /d /s /c "${line} >> ${q(logFile)} 2>&1"`;
    const bg = spawn("wscript.exe", [path.join(root, "scripts", "run-hidden.vbs")], { cwd: process.cwd(), env: { ...env, THEVEL_HIDDEN_CMD: cmd }, detached: true, windowsHide: true, stdio: "ignore" });
    bg.unref();
  } else {
    const log = fs.openSync(logFile, "a");
    const bg = spawn(process.execPath, args, { cwd: process.cwd(), env, detached: true, stdio: ["ignore", log, log] });
    bg.unref();
  }
  if (process.env.HARNESS_NO_BRAIN !== "1") {
    spawn(process.execPath, [path.join(root, "scripts", "stack.mjs"), "start", "--no-harness", "--configure"], { cwd: root, env, detached: true, windowsHide: true, stdio: "ignore" }).unref();
  }
  console.log(`THE-VEL: running in the background on http://localhost:${port}; log: ${logFile}`);
  process.exit(0);
}

const stackScript = path.join(root, "scripts", "stack.mjs");
const brainWanted = process.env.HARNESS_NO_BRAIN !== "1";

let stopping = false;
let brain = null;
let child = null;

/** Stops the brain processes the stack script started (its pid file); anything the user started stays. */
function stopBrain() {
  if (brain === null) return;
  brain.kill();
  // A brain that was already running before this launch is left running.
  if (brain.startedAny?.()) spawnSync(process.execPath, [stackScript, "stop"], { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30_000 });
  brain = null;
}

if (brainWanted) {
  console.log("THE-VEL: starting the local brain (Qwen3.5 4B model + OpenClaw Gateway) first…");
  brain = spawn(process.execPath, [stackScript, "start", "--no-harness", "--configure"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let last = "";
  let startedAny = false;
  const relay = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim() === "") continue;
      last = line.trim();
      if (/^(llama|gateway):\s+started/.test(last)) startedAny = true;
      if (/^(llama|gateway|harness|stack|wait):/.test(last)) console.log("brain  " + last);
    }
  };
  brain.stdout.on("data", relay);
  brain.stderr.on("data", relay);
  brain.on("error", (e) => console.warn("THE-VEL: the brain could not be started: " + e.message));
  brain.on("exit", (code) => {
    if (stopping) return;
    if (code === 0) console.log("THE-VEL: the brain is ready.");
    else console.warn("THE-VEL: the brain is not available (" + last + "). Routing is rule based until it is; details: npm run stack:status");
  });
  brain.startedAny = () => startedAny;
}

console.log(`THE-VEL: starting on http://localhost:${port} …`);
child = spawn(process.execPath, args, {
  cwd: process.cwd(),
  stdio: "inherit",
  windowsHide: true,
  env,
});

// Give the harness server and OpenClaw Gateway a few seconds to configure and establish connection, then open the browser
setTimeout(() => {
  if (stopping) return;
  console.log(`THE-VEL: fully connected to OpenClaw brain (Qwen3.5 4B). Opening web studio at http://localhost:${port}/ …`);
  openBrowser(`http://localhost:${port}`);
}, 5000);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // On Windows the server gets Ctrl+C itself, and kill() would end it before it cleans up.
    if (process.platform === "win32") return;
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  });
}

child.on("error", (error) => {
  console.error(`THE-VEL: failed to start the server: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  stopBrain();
  if (signal && !stopping) {
    console.error(`THE-VEL: server exited on ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 0);
});
