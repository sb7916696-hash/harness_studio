/**
 * Sends one prompt through Harness-Studio's desktop path, exactly as the router does (same manager, same
 * hidden-app rules), and prints every progress line with the second it arrived. Read-only apart from the prompt.
 *
 *   npx tsx scripts/ask_app.ts --app gemini-app "Reply with exactly one word: PONG"
 *
 * Nothing is closed: an app the user already had open stays open.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanDesktopApps } from "../packages/server/src/desktop-scan.js";
import { createDesktopManager, desktopAppsFrom, setDesktopManager } from "../packages/server/src/router/desktop/index.js";

const args = process.argv.slice(2);
const value = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const id = value("--app");
const prompt = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--app" && args[i - 1] !== "--exe").join(" ");
if (id === undefined) {
  console.error('usage: npx tsx scripts/ask_app.ts --app <id> ["<prompt>"] [--connect]');
  process.exit(2);
}

console.log("scanning this machine (read-only)…");
// `--exe <program or folder>`: the same as "Add app by path", so an app no list knows can be driven here too.
const extraPath = value("--exe");
const found = await scanDesktopApps(undefined, extraPath !== undefined ? { extraPaths: [extraPath] } : {});
const data = fs.mkdtempSync(path.join(os.tmpdir(), "ask-app-"));
const manager = createDesktopManager({
  dataDir: data,
  grants: { allowed: (x) => x === id, set: () => undefined },
  scan: () => found,
  onDemand: () => true,
});
setDesktopManager(manager);
const app = desktopAppsFrom(() => found)().find((a) => a.id === id);
if (app === undefined) {
  console.error("not a desktop app: " + id);
  process.exit(2);
}

const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + "s";

// Every window look is timed: a connect that spends its seconds before the first stage is a defect to see.
const realWindowFor = manager.windowFor.bind(manager);
manager.windowFor = async (x: string) => {
  const t = Date.now();
  try {
    return await realWindowFor(x);
  } finally {
    console.log(at() + "   (windowFor " + (Date.now() - t) + " ms)");
  }
};

if (process.argv.includes("--windows")) {
  const a = Date.now();
  const list = await manager.driver.listWindows({ exe: app.exe ?? undefined });
  console.log(at() + " listWindows " + (Date.now() - a) + " ms: " + list.map((w) => w.className + " '" + w.title.slice(0, 40) + "'").join(" | "));
  const b = Date.now();
  const found = await manager.windowFor(id).then((r) => r.win.title).catch((e: Error) => "FAILED " + e.message);
  console.log(at() + " windowFor " + (Date.now() - b) + " ms: " + found);
  const c = Date.now();
  const r2 = await manager.driver.snapshot(list[0]!).catch(() => null);
  console.log(at() + " snapshot " + (Date.now() - c) + " ms: " + (r2?.nodes.length ?? "?") + " nodes");
  manager.driver.close();
  process.exit(0);
}

if (process.argv.includes("--connect")) {
  const r = await manager.connect(id, { quick: true, onStage: (s) => console.log(at() + " stage " + (s.ok ? "ok  " : "FAIL") + " " + s.stage.padEnd(18) + " (" + s.ms + " ms) " + s.detail.slice(0, 120)) });
  console.log(at() + " CONNECT " + r.status + ": " + r.reason);
  manager.driver.close();
  process.exit(r.ok ? 0 : 1);
}

console.log(at() + " " + app.name + " (" + (app.exe ?? "?") + ") streaming…");
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());

const stream = manager.stream(id, { prompt, messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: prompt }] }] }, controller.signal, { newChat: true });
let text = "";
for await (const ev of stream) {
  if (ev.type === "thinking-delta") console.log(at() + " think " + ev.text.trimEnd());
  else if (ev.type === "text-delta") {
    text += ev.text;
    console.log(at() + " TEXT  " + ev.text.trimEnd());
  } else if (ev.type === "error") console.log(at() + " ERROR " + ev.error.kind + ": " + ev.error.detail);
  else if (ev.type === "answered-by") console.log(at() + " answered-by " + ev.appId + " (" + ev.transport + ")");
  else if (ev.type === "finish") console.log(at() + " finish " + ev.reason);
}
console.log("\n" + at() + " total. reply from the window: " + JSON.stringify(text));
manager.driver.close();
fs.rmSync(data, { recursive: true, force: true });
process.exit(0);
