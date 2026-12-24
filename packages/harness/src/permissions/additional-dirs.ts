/**
 * The `additionalDirectories` setting (permissions docs): folders outside the workspace that path tools may read and
 * write without asking, as if they had been passed with `--add-dir`. Read from the user's settings always, from the
 * folder's own settings only when the folder is trusted, and from the managed file (organisation policy).
 * Entries may be absolute, start with `~/`, or be relative to the project folder.
 */
import fs from "node:fs";
import path from "node:path";
import { managedSettingsPath } from "../settings/layers.js";

function dirsFromFile(file: string, relativeBase: string, home: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
  const list = (raw as { additionalDirectories?: unknown } | null)?.additionalDirectories;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const e = entry.trim();
    if (e === "") continue;
    const expanded = e === "~" ? home : e.startsWith("~/") || e.startsWith("~\\") ? path.join(home, e.slice(2)) : e;
    out.push(path.resolve(relativeBase, expanded)); // an absolute path stays absolute; a relative one sits in the folder
  }
  return out;
}

export function additionalDirectoryRoots(
  root: string,
  home: string,
  allowed: boolean,
  managedFile: string = managedSettingsPath(),
): string[] {
  const candidates = [
    ...dirsFromFile(path.join(home, ".harness", "settings.json"), home, home),
    ...(allowed
      ? [
          ...dirsFromFile(path.join(root, ".harness", "settings.json"), root, home),
          ...dirsFromFile(path.join(root, ".harness", "settings.local.json"), root, home),
        ]
      : []),
    ...dirsFromFile(managedFile, root, home),
  ];
  return [...new Set(candidates)];
}
