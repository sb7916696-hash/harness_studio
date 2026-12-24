#!/usr/bin/env node
/**
 * `harness-studio` — starts Harness-Studio on this machine and opens the web studio in the default browser.
 *
 *   npm install -g harness-studio
 *   harness-studio
 *   # → http://localhost:4747
 *
 * Options:
 *   --port <n>          port to listen on (default 4747, or HARNESS_PORT)
 *   --workspace <dir>   folder the agent works in (default: the current folder, or the last one used)
 *   --no-open           do not open a browser
 *   --background        run without a console window and exit (log: ~/.harness/data/logs/server.log)
 *   --version, -v       print the version
 *   --help, -h          print this help
 *
 * Environment:
 *   HARNESS_PORT        override the port
 *   HARNESS_NO_OPEN=1   do not open a browser
 *   HARNESS_DATA_DIR    where sessions, logs and the API token live (default ~/.harness/data)
 *
 * The first start creates ~/.harness (settings, agents, commands, plugins, projects and data) on this machine;
 * nothing has to be configured before the UI opens. Nothing else runs beside the server: routing uses the
 * provider key you configure in the app.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(pkgRoot, "dist", "server", "start.js");
const uiDir = path.join(pkgRoot, "dist", "web");
const uiIndex = path.join(uiDir, "index.html");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

const argv = process.argv.slice(2);
function usage() {
  return [
    "Harness-Studio " + pkg.version + " — a local coding-agent harness with a web UI.",
    "",
    "Usage: harness-studio [options] [workspace]",
    "",
    "  --port <n>          port to listen on (default 4747, or HARNESS_PORT)",
    "  --workspace <dir>   folder the agent works in (default: the current folder)",
    "  --no-open           do not open a browser",
    "  --background        run hidden and exit; log in ~/.harness/data/logs/server.log",
    "  --version, -v       print the version",
    "  --help, -h          print this help",
    "",
    "First start creates ~/.harness (settings, agents, commands, plugins, projects, data) on this machine.",
  ].join("\n");
}

if (argv.includes("--help") || argv.includes("-h")) { console.log(usage()); process.exit(0); }
if (argv.includes("--version") || argv.includes("-v")) { console.log(pkg.version); process.exit(0); }

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (!(nodeMajor >= 22)) {
  console.error(`Harness-Studio needs Node.js 22 or newer (this is ${process.version}). Install Node 22+ and run harness-studio again.`);
  process.exit(1);
}

function takeValue(flag) {
  const i = argv.indexOf(flag);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) { console.error(`Harness-Studio: ${flag} needs a value.`); process.exit(1); }
  return v;
}
const portArg = takeValue("--port") ?? argv.find((a) => a.startsWith("--port="))?.slice("--port=".length);
const port = String(portArg ?? process.env.HARNESS_PORT ?? "4747");
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) { console.error(`Harness-Studio: invalid port "${port}".`); process.exit(1); }
const workspaceArg = takeValue("--workspace") ?? argv.find((a) => a.startsWith("--workspace="))?.slice("--workspace=".length);
const positional = argv.find((a, i) => !a.startsWith("--") && !["--port", "--workspace"].includes(argv[i - 1] ?? ""));
const workspace = workspaceArg ?? positional;

const shouldOpenBrowser = process.env.HARNESS_NO_OPEN !== "1" && !argv.includes("--no-open");
const background = argv.includes("--background");

if (!fs.existsSync(serverEntry) || !fs.existsSync(uiIndex)) {
  console.error("Harness-Studio: the installed package is incomplete (missing dist/server or dist/web). Reinstall it: npm install -g harness-studio");
  process.exit(1);
}

// npm's own settings for this launch mustn't reach the projects the agent works on.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));
const args = [serverEntry, "--port", port, "--ui-dir", uiDir, "--no-open"];
if (workspace !== undefined) args.push(path.resolve(workspace));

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
  } catch { /* the address is printed below */ }
}

// `--background`: no console window at all. The server runs on its own, writes to ~/.harness/data/logs/server.log,
// and this launcher exits at once. What runs hidden is this same script without the flag, so it stays supervised.
if (background) {
  const logDir = path.join(process.env.USERPROFILE ?? process.env.HOME ?? os.homedir(), ".harness", "data", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  const supervisor = fileURLToPath(import.meta.url);
  const hiddenEnv = { ...env, HARNESS_NO_OPEN: shouldOpenBrowser ? "0" : "1" };
  if (process.platform === "win32") {
    // A hidden console of its own (bin/run-hidden.vbs): with no console at all, every console program an agent starts
    // would open a window that flashes up and closes.
    const q = (s) => '"' + s + '"';
    const line = [process.execPath, supervisor].map(q).join(" ");
    const cmd = `cmd.exe /d /s /c "${line} >> ${q(logFile)} 2>&1"`;
    const vbs = path.join(pkgRoot, "bin", "run-hidden.vbs");
    let bg;
    try {
      bg = spawn("wscript.exe", [vbs], { cwd: process.cwd(), env: { ...hiddenEnv, THEVEL_HIDDEN_CMD: cmd }, detached: true, windowsHide: true, stdio: "ignore" });
    } catch {
      console.error("Harness-Studio: could not start in the background on this system; run harness-studio normally.");
      process.exit(1);
    }
    bg.unref();
  } else {
    const log = fs.openSync(logFile, "a");
    const bg = spawn(process.execPath, [supervisor], { cwd: process.cwd(), env: hiddenEnv, detached: true, stdio: ["ignore", log, log] });
    bg.unref();
  }
  console.log(`Harness-Studio: running in the background on http://localhost:${port}; log: ${logFile}`);
  process.exit(0);
}

// First run on this machine: say what is being set up (the server creates ~/.harness itself).
const harnessHome = path.join(os.homedir(), ".harness");
if (!fs.existsSync(path.join(harnessHome, "settings.json"))) {
  console.log(`Harness-Studio: first run on this machine — creating ${harnessHome} (settings, data folder, API token).`);
}

let stopping = false;
let child = null;
/** The server is a child, so an unexpected exit can be recovered instead of ending the harness. */
const MAX_RESTARTS = 5;
let restarts = 0;

console.log(`Harness-Studio ${pkg.version}: starting on http://localhost:${port} …`);

function launch() {
  child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: "inherit", windowsHide: true, env });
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
    setTimeout(launch, waitMs);
  });
}

launch();

// Open the studio once the server has had a moment to bind. The address is printed even if no browser opens.
setTimeout(() => {
  if (stopping || !shouldOpenBrowser) return;
  console.log(`Harness-Studio: opening the web studio at http://localhost:${port}/ …`);
  openBrowser(`http://localhost:${port}`);
}, 4000);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // On Windows the server gets Ctrl+C itself, and kill() would end it before it cleans up.
    if (process.platform === "win32") return;
    try { child.kill(signal); } catch { /* already gone */ }
  });
}
