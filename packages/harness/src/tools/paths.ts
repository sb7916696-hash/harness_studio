/** Path helpers shared by the file tools (inside-workspace containment). */
import path from "node:path";
import { isWindows } from "../platform.js";

/** Resolves and ensures the path stays inside workspaceRoot. */
export function safeResolveInside(workspaceRoot: string, candidate: string, cwd = workspaceRoot): string {
  const abs = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
  const root = path.resolve(workspaceRoot);
  const rel = path.relative(root, abs);
  // Outside when the way in starts with ".." as a whole segment, or (Windows, another drive) there is no relative way at all:
  // path.relative("C:\\w", "Z:\\x") is the absolute "Z:\\x", which a plain startsWith("..") test lets through.
  // A file that merely starts with two dots ("..hidden") is inside.
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error("Path escapes the workspace root: " + candidate);
  }
  return abs;
}

/** Normalizes a path for the readFiles map (so \"a\\b" and \"a/b" collide on match). */
export function normalizeKey(absPath: string): string {
  return isWindows() ? absPath.toLowerCase() : absPath;
}
