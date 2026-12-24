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
 *
 * Nothing else runs beside the server: routing uses the provider key the user configured
 * (router/key-brain.ts), so no local model or gateway process is started.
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

  console.log(`Harness-Studio: missing build output (${missing.join(", ")}); running npm run build…`);
  // Node refuses to launch a .cmd file, which is what npm is on Windows, without a shell.
  const result = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32", windowsHide: true });
  if (result.error) {
    console.error(`Harness-Studio: build failed: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error("Harness-Studio: build failed; fix the errors above and retry `npm start`.");
    process.exit(result.status ?? 1);
  }
  if (!fs.existsSync(serverEntry) || !fs.existsSync(uiIndex)) {
    console.error("Harness-Studio: build finished but expected outputs are still missing.");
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
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name))), HARNESS_ASK_FIRST: "1" };

function openBrowser(url) {
  if (!shouldOpenBrowser) return;
  // Only the harness's own page is ever opened: never a provider, sign-in or documentation URL.
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url)) return;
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

/** True when a Harness-Studio already answers on this port: a second server could only fail on the port, again and again. */
async function alreadyRunning() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    const body = await res.json();
    return res.ok && typeof body === "object" && body !== null && "keyringBackend" in body;
  } catch {
    return false;
  }
}
async function leaveToRunning() {
  if (!(await alreadyRunning())) return;
  console.log(`Harness-Studio: already running on http://localhost:${port}; opening that one.`);
  openBrowser(`http://localhost:${port}`);
  process.exit(0);
}
await leaveToRunning();

// `npm run start:background` (or --background): no console window at all. The server runs on its
// own, writes to ~/.harness/data/logs/server.log, and this launcher exits at once. What runs hidden is
// this same script without the flag, so the server is supervised and started again if it ever stops.
if (process.argv.includes("--background")) {
  const logDir = path.join(process.env.USERPROFILE ?? process.env.HOME ?? root, ".harness", "data", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  const supervisor = fileURLToPath(import.meta.url);
  const hiddenEnv = { ...env, HARNESS_NO_OPEN: "1" };
  if (process.platform === "win32") {
    // A hidden console of its own (see scripts/run-hidden.vbs): with no console at all, every
    // console program an agent starts would open a window that flashes up and closes.
    const q = (s) => '"' + s + '"';
    const line = [process.execPath, supervisor].map(q).join(" ");
    const cmd = `cmd.exe /d /s /c "${line} >> ${q(logFile)} 2>&1"`;
    const bg = spawn("wscript.exe", [path.join(root, "scripts", "run-hidden.vbs")], { cwd: process.cwd(), env: { ...hiddenEnv, THEVEL_HIDDEN_CMD: cmd }, detached: true, windowsHide: true, stdio: "ignore" });
    bg.unref();
  } else {
    const log = fs.openSync(logFile, "a");
    const bg = spawn(process.execPath, [supervisor], { cwd: process.cwd(), env: hiddenEnv, detached: true, stdio: ["ignore", log, log] });
    bg.unref();
  }
  console.log(`Harness-Studio: running in the background on http://localhost:${port}; log: ${logFile}`);
  process.exit(0);
}

let stopping = false;
let child = null;
/** The server is a child, so an unexpected exit can be recovered instead of ending the harness. */
const MAX_RESTARTS = 5;
let restarts = 0;

console.log(`Harness-Studio: starting on http://localhost:${port} …`);

function launch() {
  child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: "inherit",
    windowsHide: true,
    env,
  });
  child.on("error", (error) => {
    console.error(`Harness-Studio: failed to start the server: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (stopping) process.exit(code ?? 0);
    if (signal) console.error(`Harness-Studio: server stopped on ${signal}`);
    else console.error(`Harness-Studio: server exited with code ${code ?? 0}`);
    restarts += 1;
    if (restarts > MAX_RESTARTS) {
      console.error(`Harness-Studio: the server stopped ${restarts} times; not restarting it again.`);
      process.exit(code ?? 1);
    }
    const waitMs = Math.min(30_000, restarts * 2_000);
    console.error(`Harness-Studio: starting it again in ${Math.round(waitMs / 1000)} s (restart ${restarts} of ${MAX_RESTARTS}).`);
    setTimeout(() => void leaveToRunning().then(launch), waitMs);
  });
}

launch();

// The UI opens once the server and the agents are up. Only the harness's own address is ever opened: a launch must
// never send the user's browser to a provider, a login or a documentation page.
setTimeout(() => {
  if (stopping || !shouldOpenBrowser) return;
  console.log(`Harness-Studio: opening the web studio at http://localhost:${port}/ …`);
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
