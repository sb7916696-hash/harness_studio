/**
 * Checks Harness-Studio's desktop driver against a real app on THIS machine.
 *   npx tsx scripts/desktop_check.ts --list
 *       prints the registry's desktop apps that are installed, and which are running. Reads only; touches no window.
 *   npx tsx scripts/desktop_check.ts --app <id> [--launch] [--exe <file.exe>] [--models]
 *       Connect on that ONE app: finds its window, brings it to the front, sends the single probe message
 *       "Reply with exactly one word: PONG", reads the reply, and prints every stage. With --models it then reads the app's
 *       model picker (read-only: it opens and closes the picker and clicks no option; select() is never called here).
 *   npx tsx scripts/desktop_check.ts --app <id> [--exe <file.exe>] --models-only
 *       skips the probe: reads the model picker only (no message is typed; Escape closes the popup). The app must be running.
 * Refused whatever you pass: Claude Desktop (it hosts Claude Code), terminals, browsers, and the process chain running this script.
 * The profile is written to a temp file, not to your data dir. It types into a real app: run it only on an app you named.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scanDesktopApps, APP_REGISTRY } from "../packages/server/src/desktop-scan.js";
import { createDesktopManager, desktopControlFor, desktopAppsFrom, setDesktopManager } from "../packages/server/src/router/desktop/index.js";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const value = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

const ps = (script: string) => execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();

console.log("scanning this machine (read-only)…");
const found = await scanDesktopApps();
const candidates = desktopAppsFrom(() => found)();

if (flag("--list") || value("--app") === undefined) {
  const procs = new Set(ps("Get-Process | ForEach-Object { $_.ProcessName.ToLower() }").split(/\s+/));
  for (const a of candidates) {
    const hit = found.find((f) => f.id === a.id);
    const running = a.exe !== null && procs.has(a.exe.replace(/\.exe$/i, "").toLowerCase());
    console.log((a.installed ? "installed " : a.installed === false ? "absent    " : "unknown   ") + (running ? "running " : "stopped ") + a.id.padEnd(18) + (a.exe ?? "(program file not known)").padEnd(28) + (hit?.path ?? ""));
  }
  console.log("\nregistry desktop apps:", APP_REGISTRY.filter((a) => a.desktop !== undefined).length, "| found installed:", candidates.filter((c) => c.installed === true).length);
  process.exit(0);
}

const id = value("--app")!;
if (id === "claude") {
  console.error("Refused: Claude Desktop hosts Claude Code sessions. It is never driven by this script.");
  process.exit(2);
}
const info = candidates.find((c) => c.id === id);
if (info === undefined) {
  console.error("Not a desktop app in the registry: " + id);
  process.exit(2);
}
const exe = value("--exe") ?? info.exe;
if (flag("--launch") && info.installed === true) {
  // Starts the app the way the Start menu does; nothing is typed into it.
  const name = info.name.replace(/'/g, "''");
  console.log("launching " + info.name + "…");
  try {
    ps("$a = Get-StartApp | Where-Object { $_.Name -like '*" + name + "*' } | Select-Object -First 1; if ($a) { Start-Process ('shell:AppsFolder\\' + $a.AppID); 'started ' + $a.Name } else { 'no start-menu entry' }");
  } catch (e) {
    console.log("launch failed: " + (e as Error).message);
  }
  await new Promise((r) => setTimeout(r, 12_000));
}
const data = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-check-"));
const manager = createDesktopManager({
  dataDir: data,
  grants: { allowed: (x) => x === id, set: () => undefined },
  scan: () => found,
});
// Override the program name when it was given or is not in the scan.
if (exe !== null && exe !== undefined) {
  const orig = manager.app.bind(manager);
  manager.app = (x: string) => {
    const a = orig(x);
    return a === undefined ? a : { ...a, exe };
  };
}
setDesktopManager(manager);
if (flag("--models-only")) {
  // No probe and no typing: the message box is only located (as a probe would), so the picker can be read.
  const { UiaDriver, ProfileStore, DesktopManager } = await import("../packages/server/src/router/desktop/index.js");
  const { findInput, signatureOf, chooseWindow } = await import("../packages/server/src/router/desktop/heuristics.js");
  const driver = new UiaDriver();
  const win = chooseWindow(await driver.listWindows({ exe: exe! }));
  if (win === null) {
    console.error("no visible window of " + exe);
    process.exit(1);
  }
  const choice = findInput((await driver.snapshot(win)).nodes);
  const profiles = new ProfileStore(null);
  profiles.set({ appId: id, exe: exe!, appVersion: null, input: signatureOf(choice!), insert: "value", send: { method: "enter" }, quietMs: 2500, newChatShortcut: null, calibratedAt: 0, verifiedAt: 0, probeMs: 0 });
  const m2 = new DesktopManager({ driver, profiles, grants: { allowed: (x) => x === id, set: () => undefined }, apps: () => [{ ...info, exe: exe! }] });
  setDesktopManager(m2);
  console.log("reading the model picker of " + info.name + " (read-only)…");
  const models = await desktopControlFor(id)!.listModels();
  if (models === null) console.log("no model picker found in this app");
  else for (const m of models) console.log("  " + (m.usable ? "usable " : "locked ") + (m.selected === true ? "[selected] " : "") + m.id + (m.lockedReason !== undefined ? "  (" + m.lockedReason + ")" : "") + (m.effortLevels !== undefined ? "  effort: " + m.effortLevels.join("/") : ""));
  driver.close();
  process.exit(0);
}
console.log("app:", info.name, "| program:", exe ?? "(unknown)", "| installed:", info.installed);
const result = await manager.connect(id, { onStage: (s) => console.log("  " + (s.ok ? "ok  " : "FAIL") + " " + s.stage.padEnd(22) + s.detail.slice(0, 160) + " (" + s.ms + " ms)") });
console.log("\nCONNECT:", result.status, "|", result.reason);
if (result.reply !== undefined) console.log("reply read from the window:", JSON.stringify(result.reply));
if (result.profile !== undefined) console.log("profile:", JSON.stringify({ input: result.profile.input, insert: result.profile.insert, send: result.profile.send, quietMs: result.profile.quietMs, appVersion: result.profile.appVersion }));
if (result.ok && flag("--reuse")) {
  // Cheap re-verify: one more probe, this time from the stored profile (its way of finding the box and sending is tried first).
  const { converse, PROBE_PROMPT } = await import("../packages/server/src/router/desktop/index.js");
  const { win } = await manager.windowFor(id);
  const again = await converse(manager.driver, win, PROBE_PROMPT, { profile: manager.profile(id), onStage: (s) => console.log("  reuse " + (s.ok ? "ok  " : "FAIL") + " " + s.stage.padEnd(22) + s.detail.slice(0, 120)) });
  console.log("REUSE reply:", JSON.stringify(again.reply), "| sent with", again.send.method);
}
if (result.ok && flag("--models")) {
  const control = desktopControlFor(id);
  console.log("\nreading the model picker (read-only)…");
  try {
    const models = await control!.listModels();
    if (models === null) console.log("no model picker found in this app");
    else for (const m of models) console.log("  " + (m.usable ? "usable " : "locked ") + (m.selected === true ? "[selected] " : "") + m.id + (m.lockedReason !== undefined ? "  (" + m.lockedReason + ")" : "") + (m.effortLevels !== undefined ? "  effort: " + m.effortLevels.join("/") : ""));
  } catch (e) {
    console.log("listModels failed: " + (e as Error).message);
  }
}
fs.rmSync(data, { recursive: true, force: true });
process.exit(result.ok ? 0 : 1);
