#!/usr/bin/env node
/**
 * `harness-studio`: starts Harness-Studio on this computer and opens it in the default browser.
 *
 *   harness-studio              start it (hidden, no window stays open) and open the page; when it already runs, just open the page
 *   harness-studio stop         end it
 *   harness-studio status       whether it runs, and where
 *   harness-studio logs         the last lines of its log
 *   harness-studio update       install the newest version (the installed app; handled by bin/harness-studio.cmd)
 *   harness-studio uninstall    remove it (the installed app; handled by bin/harness-studio.cmd)
 *
 * Two parts: this launcher, and a supervisor (this same file with --supervise) that runs hidden, starts the server, starts it again if
 * it ever stops by itself, and listens on a private pipe for "stop". Only the user's own account can talk to that pipe.
 *
 * The first start creates ~/.harness (settings, agents, commands, plugins, projects and data). Nothing on the computer is scanned,
 * connected or controlled before the user has answered the first-start page (HARNESS_ASK_FIRST, server setup.ts).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const pkgRoot = path.resolve(path.dirname(self), "..");
const serverEntry = path.join(pkgRoot, "dist", "server", "start.js");
const uiDir = path.join(pkgRoot, "dist", "web");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const windows = process.platform === "win32";
const DEFAULT_PORT = 4747;
const COMMANDS = ["open", "stop", "status", "logs", "forget-keys"];

const argv = process.argv.slice(2);
const say = (line) => console.log(line);
function fail(line) {
  console.error("Harness-Studio: " + line);
  process.exit(1);
}

const usage = `Harness-Studio ${pkg.version}: a coding agent on your own computer, used in your browser.

Usage: harness-studio [command] [options] [folder]

  (no command)        start it and open it in your browser
  stop                end it
  status              whether it is running, and where
  logs                the last lines of its log
  update              install the newest version
  uninstall           remove it from this computer

  --port <n>          the port to use (default ${DEFAULT_PORT}, or the next free one)
  --no-open           do not open the browser
  --foreground        run in this window and show the log here (Ctrl+C ends it)
  --version, --help

A folder is the one the agent works in; without one it is the folder you are in, or the last one used.
Your settings, chats and data are in ${path.join(os.homedir(), ".harness")}.`;

if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") { say(usage); process.exit(0); }
if (argv.includes("--version") || argv.includes("-v")) { say(pkg.version); process.exit(0); }
if (Number(process.versions.node.split(".")[0]) < 22) fail(`it needs Node.js 22 or newer (this is ${process.version}).`);
if (!fs.existsSync(serverEntry) || !fs.existsSync(path.join(uiDir, "index.html"))) fail("this installation is incomplete. Install it again.");

/** The value of --name, given as `--name value` or `--name=value`. */
function option(name) {
  const i = argv.findIndex((a) => a === name || a.startsWith(name + "="));
  if (i < 0) return undefined;
  const value = argv[i].includes("=") ? argv[i].slice(name.length + 1) : argv[i + 1];
  if (value === undefined || value === "" || value.startsWith("--")) fail(`${name} needs a value.`);
  return value;
}
const KNOWN = ["--port", "--workspace", "--no-open", "--foreground", "--background", "--supervise"];
for (const a of argv) if (a.startsWith("-") && !KNOWN.includes(a.split("=")[0])) fail(`unknown option ${a} (see harness-studio --help).`);

const wantedPort = option("--port") ?? process.env.HARNESS_PORT;
if (wantedPort !== undefined && (!/^\d+$/.test(wantedPort) || Number(wantedPort) < 1 || Number(wantedPort) > 65535)) fail(`"${wantedPort}" is not a port.`);
const plain = argv.filter((a, i) => !a.startsWith("--") && !["--port", "--workspace"].includes(argv[i - 1] ?? ""));
const command = COMMANDS.includes(plain[0] ?? "") ? plain.shift() : "open";
const workspace = option("--workspace") ?? plain[0];
if (workspace !== undefined && !fs.existsSync(path.resolve(workspace))) fail(`there is no folder "${workspace}".`);
const mayOpen = process.env.HARNESS_NO_OPEN !== "1" && !argv.includes("--no-open");

const dataDir = process.env.HARNESS_DATA_DIR ?? path.join(os.homedir(), ".harness", "data");
const logFile = path.join(dataDir, "logs", "launcher.log");
const stateFile = path.join(dataDir, "launcher.json");
/** One per user and data folder. On Windows a named pipe, whose default access lets only its owner (and administrators) write to it. */
const pipeName = "harness-studio-" + crypto.createHash("sha256").update(path.resolve(dataDir).toLowerCase()).digest("hex").slice(0, 20);
const pipe = windows ? "\\\\.\\pipe\\" + pipeName : path.join(dataDir, "launcher.sock");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a Harness-Studio answers on this port. */
async function answers(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    const body = await res.json();
    return res.ok && typeof body === "object" && body !== null && "keyringBackend" in body;
  } catch {
    return false;
  }
}
const isFree = (port) => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once("error", () => resolve(false));
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
});

/** Sends one word to the supervisor; null when there is none. */
const ask = (word) => new Promise((resolve) => {
  const socket = net.connect(pipe);
  let reply = "";
  const done = (value) => { socket.destroy(); resolve(value); };
  socket.setTimeout(3_000, () => done(null));
  socket.on("connect", () => socket.write(word + "\n"));
  socket.on("data", (d) => { reply += d; });
  socket.on("end", () => done(reply.trim()));
  socket.on("error", () => done(null));
});

/** Where it runs now: its own supervisor's port first, then the usual one (started another way, such as `npm start`). */
async function running() {
  const reply = await ask("status");
  const own = reply === null ? NaN : Number(reply);
  if (Number.isInteger(own) && own > 0) return { port: own, own: true };
  const port = Number(wantedPort ?? DEFAULT_PORT);
  return (await answers(port)) ? { port, own: false } : null;
}

function openPage(port) {
  const url = `http://localhost:${port}/`;
  if (!mayOpen) return say(`Harness-Studio: ${url}`);
  say(`Harness-Studio: opening ${url}`);
  // Only its own address is ever opened, with the program the user has set for web pages.
  const [file, args] = windows ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => say(`Harness-Studio: open ${url} in your browser.`));
  child.unref();
}

/** The folder to work in: the one named, else the one this was typed in, unless that is no place for projects. */
function folderFor() {
  if (workspace !== undefined) return path.resolve(workspace);
  const here = process.cwd();
  const under = (parent) => parent !== undefined && parent !== "" && !path.relative(parent, here).startsWith("..") && !path.isAbsolute(path.relative(parent, here));
  const home = os.homedir();
  const unfit = path.resolve(here) === path.resolve(home) || path.parse(here).root === path.resolve(here) || under(pkgRoot) || under(path.dirname(pkgRoot))
    || under(process.env.SystemRoot) || under(process.env.ProgramFiles) || under(process.env["ProgramFiles(x86)"]);
  if (!unfit) return here;
  let last;
  try { last = JSON.parse(fs.readFileSync(path.join(home, ".harness", "state.json"), "utf8")).lastWorkspace; } catch { /* none yet */ }
  if (typeof last === "string" && fs.existsSync(last)) return last;
  const own = path.join(home, "Harness-Studio Projects");
  fs.mkdirSync(own, { recursive: true });
  return own;
}

/** npm's settings for a launch, and those of an outer harness, must not reach the projects the agent works on. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

async function choosePort() {
  if (wantedPort !== undefined) {
    if (await isFree(Number(wantedPort))) return Number(wantedPort);
    fail(`another program uses port ${wantedPort}. Choose one with --port.`);
  }
  for (let port = DEFAULT_PORT; port < DEFAULT_PORT + 20; port += 1) if (await isFree(port)) return port;
  return fail("no free port was found. Choose one with --port.");
}

// ---- the supervisor ----

async function supervise(port, folder, log) {
  let child = null;
  let stopping = false;
  let restarts = 0;
  const note = (line) => log(`[${new Date().toISOString()}] ${line}`);
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.once("data", (word) => {
      if (word.trim() === "status") return socket.end(String(port));
      if (word.trim() !== "stop") return socket.end();
      note("asked to stop");
      void stop().then(() => { socket.end("stopped"); setTimeout(() => process.exit(0), 200); });
      return undefined;
    });
  });
  async function stop() {
    stopping = true;
    if (child === null || child.exitCode !== null) return;
    const ended = new Promise((resolve) => child.once("exit", resolve));
    if (child.connected) child.send("stop");
    else child.kill();
    // It closes its agents and saves first; if it hangs it is ended.
    if ((await Promise.race([ended.then(() => true), wait(12_000)])) !== true) { child.kill("SIGKILL"); await ended; }
  }
  if (!windows) fs.rmSync(pipe, { force: true });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
  fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, port, version: pkg.version, startedAt: Date.now() }) + "\n");

  const launch = () => {
    const env = { ...cleanEnv(), HARNESS_ASK_FIRST: "1", HARNESS_NO_OPEN: "1" };
    child = spawn(process.execPath, [serverEntry, folder, "--port", String(port), "--ui-dir", uiDir, "--no-open"], { cwd: folder, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const born = Date.now();
    child.stdout.on("data", (d) => log(String(d).trimEnd()));
    child.stderr.on("data", (d) => log(String(d).trimEnd()));
    child.on("error", (e) => note("the server could not be started: " + e.message));
    child.on("exit", (code) => {
      if (stopping) return;
      // One that ran for a while and then stopped is started again at once; one that keeps failing is given up.
      restarts = Date.now() - born > 10 * 60_000 ? 1 : restarts + 1;
      note(`the server ended by itself (code ${code}); ${restarts > 5 ? "giving up" : "starting it again"}`);
      if (restarts > 5) process.exit(1);
      setTimeout(launch, Math.min(30_000, restarts * 2_000));
    });
  };
  note(`Harness-Studio ${pkg.version} on port ${port}, folder ${folder}`);
  launch();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void stop().then(() => process.exit(0)));
}

/** Starts the supervisor with no window. What it needs is passed in its environment, so no name can break a command line. */
function startHidden(port, folder) {
  const env = { ...cleanEnv(), HARNESS_LAUNCH: JSON.stringify({ port, folder }) };
  const options = { cwd: os.homedir(), detached: true, windowsHide: true, stdio: "ignore" };
  // A hidden console of its own (bin/run-hidden.vbs): with none at all, every console program an agent starts would flash up a window.
  const child = windows
    ? spawn("wscript.exe", ["//B", "//Nologo", path.join(pkgRoot, "bin", "run-hidden.vbs")], { ...options, env: { ...env, THEVEL_HIDDEN_CMD: `"${process.execPath}" "${self}" --supervise` } })
    : spawn(process.execPath, [self, "--supervise"], { ...options, env });
  child.on("error", (e) => fail(`it could not be started hidden (${e.message}). Try harness-studio --foreground.`));
  child.unref();
}

function fileLog() {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  try { if (fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, logFile + ".old"); } catch { /* none yet */ }
  return (line) => { try { fs.appendFileSync(logFile, line + "\n"); } catch { /* a full disk must not end it */ } };
}

// ---- the commands ----

if (argv.includes("--supervise")) {
  const { port, folder } = JSON.parse(process.env.HARNESS_LAUNCH ?? "{}");
  delete process.env.HARNESS_LAUNCH;
  delete process.env.THEVEL_HIDDEN_CMD;
  const log = fileLog();
  process.on("uncaughtException", (e) => { log("launcher: " + (e.stack ?? e.message)); process.exit(1); });
  await supervise(port, folder, log);
} else if (command === "status") {
  const now = await running();
  say(now === null ? "Harness-Studio is not running." : `Harness-Studio ${pkg.version} is running on http://localhost:${now.port}/`);
  process.exit(now === null ? 1 : 0);
} else if (command === "logs") {
  try { say(fs.readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n")); } catch { say("There is no log yet."); }
} else if (command === "stop") {
  const now = await running();
  if (now === null) say("Harness-Studio is not running.");
  else if (!now.own) fail(`it was started another way (port ${now.port}); end it where it was started.`);
  else {
    await ask("stop");
    for (let i = 0; i < 60 && (await ask("status")) !== null; i += 1) await wait(250);
    if ((await ask("status")) !== null) fail("it did not stop. Try again in a moment.");
    fs.rmSync(stateFile, { force: true });
    say("Harness-Studio has stopped.");
  }
} else if (command === "forget-keys") {
  // Used by the uninstaller when the user also deletes their data: the keys are in the system's credential store, not in the data folder.
  const { Vault } = await import(new URL("../dist/server/index.js", import.meta.url).href);
  const vault = new Vault({ dataDir });
  let n = 0;
  for (const entry of await vault.list()) if (await vault.delete(entry.keyId).catch(() => false)) n += 1;
  say(`${n} saved key${n === 1 ? "" : "s"} removed.`);
  process.exit(0);
} else {
  const now = await running();
  if (now !== null) {
    openPage(now.port);
  } else {
    fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });
    const port = await choosePort();
    const folder = folderFor();
    const isNew = !fs.existsSync(path.join(os.homedir(), ".harness", "settings.json"));
    if (isNew) say(`Harness-Studio: first start. Your settings and chats will be in ${path.join(os.homedir(), ".harness")}`);
    say(`Harness-Studio ${pkg.version}: starting (folder ${folder}). The first start can take a minute…`);
    if (argv.includes("--foreground")) await supervise(port, folder, say);
    else startHidden(port, folder);
    let up = false;
    // A dot now and then shows that it is still at it.
    for (let i = 0; i < 240 && !up; i += 1) { up = await answers(port); if (!up) { if (i % 8 === 7) process.stdout.write("."); await wait(250); } }
    process.stdout.write("\n");
    if (!up) fail(`it did not start within a minute. See: harness-studio logs`);
    openPage(port);
    if (!argv.includes("--foreground")) say("It keeps running after you close this window. To end it: harness-studio stop");
  }
}
