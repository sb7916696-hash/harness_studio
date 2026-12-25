/**
 * `harness-studio update` and `harness-studio uninstall` of the installed Windows app (called by bin/harness-studio.cmd).
 *
 * This program checks, asks and prepares; the folder it runs from cannot be replaced or removed while it runs, so that last move is
 * made by the .cmd file, and only when this ends with exit code 0. An update is the release's zip, checked against its published
 * SHA-256 checksum: no script is downloaded or run. For scripts: HARNESS_YES=1 answers yes (an uninstall then keeps the user's data).
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const LATEST = "https://github.com/sb7916696-hash/harness_studio/releases/latest";
const RELEASES = LATEST + "/download/";
const FILE = "harness-studio-win-x64.zip";
const [action, folder] = process.argv.slice(2);
const target = path.resolve(folder ?? "");
const yes = process.env.HARNESS_YES === "1";
const system = (name) => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
const say = (line) => console.log("  " + line);
/** Any code but 0: the .cmd file then leaves the installation as it is. */
const leave = (line) => { say(line); process.exit(1); };
/** The download's folder; removed however this ends. */
let work = null;
process.on("exit", () => { if (work !== null) try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* the system clears its temporary folder */ } });

function markOf(dir) {
  try {
    const mark = JSON.parse(fs.readFileSync(path.join(dir, "harness-studio.install.json"), "utf8"));
    return mark.app === "harness-studio" ? mark : null;
  } catch {
    return null;
  }
}

async function ask(question) {
  if (yes) return "y";
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question("  " + question + " ")).trim(); } finally { rl.close(); }
}
const agreed = (answer) => /^y(?:es)?$/i.test(answer);

function stopRunning() {
  spawnSync(process.execPath, [path.join(target, "app", "bin", "harness-studio.mjs"), "stop"], { stdio: ["ignore", "inherit", "inherit"] });
}

// ---- the user's PATH, read and written as it is stored, so entries such as %USERPROFILE%\bin stay as they are ----

function removeFromPath(dir) {
  let text;
  try { text = execFileSync(system("reg.exe"), ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" }); } catch { return; }
  const found = /^\s+Path\s+(REG_(?:EXPAND_)?SZ)\s+(.*)$/im.exec(text);
  if (found === null) return;
  const entries = found[2].trim().split(";").filter((e) => e !== "");
  const same = (e) => e.replace(/\\+$/, "").toLowerCase() === dir.toLowerCase();
  if (!entries.some(same)) return;
  execFileSync(system("reg.exe"), ["add", "HKCU\\Environment", "/v", "Path", "/t", found[1], "/d", entries.filter((e) => !same(e)).join(";"), "/f"], { stdio: "ignore" });
  // Setting any variable tells running programs to read the settings again; this one is taken out at once.
  try {
    execFileSync(system("setx.exe"), ["HARNESS_STUDIO_REFRESH", "1"], { stdio: "ignore" });
    execFileSync(system("reg.exe"), ["delete", "HKCU\\Environment", "/v", "HARNESS_STUDIO_REFRESH", "/f"], { stdio: "ignore" });
  } catch { /* new windows read it anyway */ }
}

async function uninstall() {
  console.log("");
  say("This removes Harness-Studio from " + target);
  if (!agreed(await ask("Continue? [y/N]"))) leave("Nothing was removed.");
  stopRunning();
  const data = path.join(os.homedir(), ".harness");
  if (!yes && fs.existsSync(data)) {
    console.log("");
    say("Your chats, settings, notes and saved API keys are kept (" + data + ").");
    say("They stay unless you want them gone too. That cannot be undone.");
    if ((await ask("To delete them as well, type  delete  (Enter keeps them):")).toLowerCase() === "delete") {
      spawnSync(process.execPath, [path.join(target, "app", "bin", "harness-studio.mjs"), "forget-keys"], { stdio: "inherit" });
      fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      say("Your data was deleted.");
    } else say("Your data was kept.");
  }
  removeFromPath(path.join(target, "bin"));
  // The Start menu entry and the line in Windows' list of apps, only when they are this installation's.
  const apps = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Harness-Studio";
  let listed = "";
  try { listed = execFileSync(system("reg.exe"), ["query", apps, "/v", "InstallLocation"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { /* not listed */ }
  if (listed.toLowerCase().includes(target.toLowerCase())) {
    execFileSync(system("reg.exe"), ["delete", apps, "/f"], { stdio: "ignore" });
    fs.rmSync(path.join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "Harness-Studio.lnk"), { force: true });
  }
}

/** The version of the newest release, from the address its page leads to; null when that cannot be read. */
async function newest() {
  if (process.env.HARNESS_PACKAGE !== undefined) return null;
  try {
    const res = await fetch(LATEST, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(15_000) });
    return /\/tag\/v(\d+\.\d+\.\d+)$/.exec(res.headers.get("location") ?? "")?.[1] ?? null;
  } catch {
    return null;
  }
}

/** A release file, or the one named for a test. */
async function fetchTo(name, file) {
  if (process.env.HARNESS_PACKAGE !== undefined) return fs.copyFileSync(process.env.HARNESS_PACKAGE + name.slice(FILE.length), file);
  // Windows' own downloader shows how far it is, gives up on a connection that stands still, and tries again.
  if (name === FILE && fs.existsSync(system("curl.exe"))) {
    const curl = spawnSync(system("curl.exe"), ["--fail", "--location", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "30", "--retry", "4", "--retry-delay", "2", "--progress-bar", "--output", file, RELEASES + name], { stdio: "inherit" });
    if (curl.status !== 0) throw new Error(`the download stopped (curl error ${curl.status}); check your internet connection`);
    return undefined;
  }
  const res = await fetch(RELEASES + name);
  if (!res.ok || res.body === null) throw new Error("the download answered " + res.status);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
  return undefined;
}

async function update() {
  const now = markOf(target).version;
  const next = target + ".new";
  say(`Installed: ${now}. Looking for a newer version…`);
  const latest = await newest();
  if (latest === now) {
    say(`You already have the newest version, ${now}. Opening it…`);
    spawnSync(process.execPath, [path.join(target, "app", "bin", "harness-studio.mjs")], { stdio: "inherit" });
    process.exit(1); // nothing to replace
  }
  work = fs.mkdtempSync(path.join(os.tmpdir(), "harness-studio-"));
  try {
    say(`Downloading ${latest ?? "the newest version"} (about 60 MB)…`);
    const zip = path.join(work, FILE);
    await fetchTo(FILE, zip);
    await fetchTo(FILE + ".sha256", zip + ".sha256");
    const expected = fs.readFileSync(zip + ".sha256", "utf8").trim().split(/\s+/)[0].toLowerCase();
    const actual = crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
    if (!/^[0-9a-f]{64}$/.test(expected) || expected !== actual) leave("The download does not match its published checksum, so it was not installed. Nothing was changed.");
    say("Unpacking…");
    execFileSync(system("tar.exe"), ["-xf", zip, "-C", work]);
    const fresh = markOf(path.join(work, "Harness-Studio"));
    if (fresh === null) leave("The download is not a Harness-Studio package. Nothing was changed.");
    if (fresh.version === now && process.env.HARNESS_PACKAGE === undefined) leave(`You already have the newest version, ${now}. Type harness-studio to open it.`);
    for (const left of [next, target + ".old"]) if (fs.existsSync(left)) { if (markOf(left) === null) leave(`${left} is in the way. Nothing was changed.`); fs.rmSync(left, { recursive: true, force: true }); }
    fs.cpSync(path.join(work, "Harness-Studio"), next, { recursive: true });
    stopRunning();
    say(`Installing ${fresh.version}…`);
  } catch (e) {
    fs.rmSync(next, { recursive: true, force: true });
    leave(`The update did not work: ${e.message}. Nothing was changed.`);
  }
}

if (process.platform !== "win32" || folder === undefined || markOf(target) === null) leave("This is not an installed Harness-Studio. Nothing was changed.");
if (action === "uninstall") await uninstall();
else if (action === "update") await update();
else leave("Unknown command.");
