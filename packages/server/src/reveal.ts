/**
 * Opening the OS file manager at a file (selected) or a folder. Deliberately not a
 * browser: configuration and project files are inspected in the user's own explorer.
 *
 * The window must be visible, so the launch is NOT hidden on Windows: a hidden start
 * (STARTUPINFO wShowWindow = SW_HIDE) makes Explorer open its folder window invisible,
 * which looks exactly like nothing happened.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function revealInFileManager(target: string, deps: { spawn?: typeof spawn } = {}): void {
  // A real launch is never made from a test; an injected spawn is how one checks the arguments.
  if (deps.spawn === undefined && process.env.VITEST !== undefined) return;
  const isDir = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
  const start = deps.spawn ?? spawn;
  try {
    if (process.platform === "win32") {
      start("explorer.exe", [isDir ? target : "/select," + target], { detached: true, stdio: "ignore" }).unref();
      return;
    }
    if (process.platform === "darwin") {
      start("open", isDir ? [target] : ["-R", target], { detached: true, stdio: "ignore" }).unref();
      return;
    }
    start("xdg-open", [isDir ? target : path.dirname(target)], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // No file manager (a headless host): the path is still returned to the caller.
  }
}
