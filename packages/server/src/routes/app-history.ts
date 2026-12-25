/**
 * The harness's own folder for apps and CLIs that insist on a project path when there is no project (a connection test, a
 * "choose a folder" box the harness has to fill in): `~/.harness/session-folder` (owner's choice), made at the first
 * start, with one folder per app inside. An app's session is opened there and used again, never in a project the app has open.
 * It is never the working folder of a real task: a task always runs in the user's own workspace.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where the folder is (nothing is created). `HARNESS_APP_HISTORY_DIR` moves it. */
export function appHistoryRoot(userHome: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const set = env.HARNESS_APP_HISTORY_DIR;
  return set !== undefined && set.trim() !== "" ? path.resolve(set) : path.join(userHome, ".harness", "session-folder");
}

/** One path segment from an app id: letters, digits, dot, dash and underscore only, never `.` or `..`. */
function segment(appId: string): string {
  const clean = appId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 64);
  return clean === "" ? "app" : clean;
}

/** The folder (one per app when `appId` is given), created on demand. */
export function appHistoryDir(options: { appId?: string; userHome?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const root = appHistoryRoot(options.userHome, options.env);
  const dir = options.appId === undefined ? root : path.join(root, segment(options.appId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The folder to hand an app that needs one: the task's own folder when there is one (it is returned unchanged), else the
 * app-history folder. Only the second case creates anything.
 */
export function folderForApp(projectPath: string | null | undefined, options: { appId?: string; userHome?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return projectPath !== null && projectPath !== undefined && projectPath.trim() !== "" ? projectPath : appHistoryDir(options);
}
