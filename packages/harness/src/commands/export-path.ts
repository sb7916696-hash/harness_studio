/**
 * Safe targets for `/export` and `/add-dir` (security finding F14).
 *
 * `/export` may only write a new Markdown file inside the workspace (or an extra allowed root such as the data
 * folder): real-path containment (symlinks and junctions cannot escape), no drive-relative / UNC / device /
 * stream names, no `..`, nothing inside `.git`, `.harness`, `node_modules`, and an existing file is refused
 * unless the caller passes `overwrite` (the `--force` argument).
 * `/add-dir` only accepts a real folder that is not a drive root, not the home folder (or a parent of it), and
 * not a protected location such as `~/.ssh` or `~/.aws`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWin = process.platform === "win32";
const norm = (p: string): string => (isWin ? p.toLowerCase() : p);

/** Folder names nothing may be exported into. */
const NO_EXPORT_SEGMENTS = new Set([".git", ".harness", "node_modules", ".openclaw-harness-state"]);
/** Folders (under home, or anywhere by name) that `/add-dir` refuses. */
const PROTECTED_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".harness", ".openclaw-harness-state", ".config/gcloud"];
const PROTECTED_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".harness", ".openclaw-harness-state"]);

export type PathVerdict = { ok: true; target: string } | { ok: false; error: string };
export type DirVerdict = { ok: true; dir: string } | { ok: false; error: string };

/** Split `"notes.md --force"` into the file name and the overwrite flag. */
export function parseExportArgs(args: string | undefined): { file: string | undefined; overwrite: boolean } {
  const parts = (args ?? "").trim().split(/\s+/).filter((p) => p !== "");
  const overwrite = parts.some((p) => p === "--force" || p === "--overwrite" || p === "-f");
  const rest = parts.filter((p) => p !== "--force" && p !== "--overwrite" && p !== "-f");
  return { file: rest.length > 0 ? (args ?? "").trim().replace(/(^|\s)(--force|--overwrite|-f)(?=\s|$)/g, " ").trim() : undefined, overwrite };
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(norm(root), norm(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Nearest existing ancestor's real path plus the not-yet-existing tail. */
function realWithTail(p: string): string | null {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    const real = realOrNull(cur);
    if (real !== null) return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Resolve `name` to a file this session may create. `roots[0]` is the workspace (relative names resolve there).
 * Never writes anything; `writeExportFile` does that with an exclusive open.
 */
export function safeExportTarget(roots: string[], name: string, opts: { overwrite?: boolean } = {}): PathVerdict {
  const raw = name.trim();
  if (raw === "" || raw.includes("\0")) return { ok: false, error: "/export needs a file name." };
  if (/[\r\n]/.test(raw)) return { ok: false, error: "/export: the file name has a line break." };
  if (isWin) {
    if (/^[a-zA-Z]:(?![\\/])/.test(raw)) return { ok: false, error: "/export: drive-relative paths (C:name) are not allowed." };
    if (/^[\\/]{2}/.test(raw)) return { ok: false, error: "/export: network (UNC), device and \\\\?\\ paths are not allowed." };
    if (/^[\\/](?![\\/])/.test(raw)) return { ok: false, error: "/export: drive-relative paths are not allowed; use a path inside the workspace." };
    const afterDrive = raw.replace(/^[a-zA-Z]:/, "");
    if (afterDrive.includes(":")) return { ok: false, error: "/export: ':' (alternate data streams) is not allowed in the name." };
    if (/[<>"|?*]/.test(raw)) return { ok: false, error: "/export: the file name has characters Windows does not allow." };
  }
  const root0 = roots[0];
  if (!root0) return { ok: false, error: "/export writes inside the workspace only." };
  const realRoots = roots.map((r) => realOrNull(path.resolve(r)) ?? path.resolve(r));
  const workspace = path.resolve(root0);
  let target = path.resolve(workspace, raw);
  if (path.extname(target).toLowerCase() !== ".md") target += ".md";
  const lexicalRoot = roots.map((r) => path.resolve(r)).find((r) => inside(r, target));
  if (lexicalRoot === undefined) return { ok: false, error: "/export writes inside the workspace only: " + workspace };
  if (norm(target) === norm(lexicalRoot)) return { ok: false, error: "/export needs a file name, not a folder." };

  const real = realWithTail(target);
  if (real === null) return { ok: false, error: "/export: cannot resolve " + target };
  const realRoot = realRoots.find((r) => inside(r, real));
  if (realRoot === undefined) return { ok: false, error: "/export: " + target + " leads outside the workspace (symlink or junction); refused." };

  const segments = path.relative(realRoot, real).split(/[\\/]/).slice(0, -1).map((s) => s.toLowerCase());
  const blocked = segments.find((s) => NO_EXPORT_SEGMENTS.has(s));
  if (blocked !== undefined) return { ok: false, error: "/export does not write inside " + blocked + "." };

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(target);
  } catch { /* new file */ }
  if (existing !== null) {
    if (existing.isSymbolicLink()) return { ok: false, error: "/export: " + target + " is a link; refused." };
    if (!existing.isFile()) return { ok: false, error: "/export: " + target + " is not a regular file." };
    if (opts.overwrite !== true) return { ok: false, error: "/export: " + target + " already exists. Add --force to overwrite it, e.g. /export " + path.basename(target) + " --force" };
  }
  return { ok: true, target };
}

/** Write the export: exclusive create, or truncate only a regular file when overwriting was confirmed. */
export function writeExportFile(target: string, text: string, overwrite: boolean): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, overwrite ? "w" : "wx");
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Validate a folder for `/add-dir`. Returns its real path. `home` defaults to the user's home folder.
 */
export function validateAddDir(cwd: string, dir: string, home: string = os.homedir()): DirVerdict {
  const raw = dir.trim().replace(/^["']|["']$/g, "");
  if (raw === "" || raw.includes("\0")) return { ok: false, error: "Usage: /add-dir <path>" };
  if (isWin && /^[\\/]{2}/.test(raw)) return { ok: false, error: "Refused: network (UNC) and device paths cannot be added." };
  const abs = path.resolve(cwd, raw);
  let real: string;
  try {
    if (!fs.statSync(abs).isDirectory()) return { ok: false, error: "Not a folder: " + abs };
    real = fs.realpathSync.native(abs);
  } catch {
    return { ok: false, error: "Not a folder: " + abs };
  }
  if (isWin && /^[\\/]{2}/.test(real) && !/^\\\\\?\\[a-zA-Z]:/.test(real)) return { ok: false, error: "Refused: network (UNC) paths cannot be added: " + real };
  real = real.replace(/^\\\\\?\\(?=[a-zA-Z]:)/, "");
  if (norm(path.parse(real).root) === norm(real)) return { ok: false, error: "Refused: " + real + " is a drive/filesystem root. Add a project folder instead." };
  const realHome = realOrNull(home) ?? path.resolve(home);
  if (inside(real, realHome)) return { ok: false, error: "Refused: " + real + " is your home folder (or contains it). Add a project folder instead." };
  const segments = real.split(/[\\/]/).map((s) => s.toLowerCase());
  const hit = segments.find((s) => PROTECTED_SEGMENTS.has(s));
  if (hit !== undefined) return { ok: false, error: "Refused: " + real + " is inside a protected folder (" + hit + ")." };
  for (const p of PROTECTED_HOME_DIRS) {
    const protectedDir = realOrNull(path.join(realHome, ...p.split("/"))) ?? path.join(realHome, ...p.split("/"));
    if (inside(protectedDir, real) || inside(real, protectedDir)) return { ok: false, error: "Refused: " + real + " is or contains a protected location (" + protectedDir + ")." };
  }
  const sys = process.env["SystemRoot"];
  if (isWin && sys !== undefined && sys !== "" && inside(sys, real)) return { ok: false, error: "Refused: " + real + " is a system folder." };
  return { ok: true, dir: real };
}
