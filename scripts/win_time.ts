/** Times the parts of a desktop window lookup. Read-only. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanDesktopApps } from "../packages/server/src/desktop-scan.js";
import { createDesktopManager, desktopAppsFrom, setDesktopManager } from "../packages/server/src/router/desktop/index.js";

const id = process.argv[2] ?? "gemini-app";
const t = (label: string, ms: number) => console.log(label.padEnd(22) + ms + " ms");
const found = await scanDesktopApps();
const manager = createDesktopManager({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "mt-")), grants: { allowed: () => true, set: () => undefined }, scan: () => found, onDemand: () => true });
setDesktopManager(manager);
const app = desktopAppsFrom(() => found)().find((a) => a.id === id);
if (app === undefined) throw new Error("no app " + id);
const exe = (app.exe ?? "").replace(/^.*[\\/]/, "");
console.log("app " + app.name + " exe=" + exe);

let s = Date.now();
const chain = await manager.driver.ancestors(process.pid);
t("ancestors(1st)", Date.now() - s);
s = Date.now();
await manager.driver.ancestors(process.pid);
t("ancestors(2nd)", Date.now() - s);
s = Date.now();
const wins = await manager.driver.listWindows({ exe });
t("listWindows", Date.now() - s);
console.log("windows: " + wins.map((w) => w.title + " [" + w.pid + "] visible=" + w.visible).join(" | "));
s = Date.now();
await manager.windowFor(id);
t("windowFor(total)", Date.now() - s);
manager.driver.close();
fs.rmSync(manager.constructor.name, { recursive: true, force: true });
process.exit(0);
