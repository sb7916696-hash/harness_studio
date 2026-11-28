/**
 * The project's folders and files in a few lines, so every model (also one that takes over in the middle of a task) puts new files
 * where files of that kind already are instead of inventing a second place. Names only; nothing is opened.
 */
import fs from "node:fs";
import path from "node:path";

/** Folders that are not the project's own source: packages, builds, tool state, data. */
const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "target", "vendor", "venv", "__pycache__"]);
const DEPTH = 5;
const FILES_PER_FOLDER = 12;
const FOLDERS = 60;

export function projectLayout(root: string): string[] {
  const lines: string[] = [];
  let more = false;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (lines.length >= FOLDERS) {
      more = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name) && !/(?:^|[-_])data$/.test(e.name)).map((e) => e.name).sort();
    const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort();
    // "(empty)" only for a folder with nothing at all in it, not one holding only packages or builds.
    if (files.length > 0 || (entries.length === 0 && rel !== "")) {
      const shown = files.slice(0, FILES_PER_FOLDER).join(", ") + (files.length > FILES_PER_FOLDER ? ", +" + (files.length - FILES_PER_FOLDER) + " more" : "");
      lines.push((rel === "" ? "./" : rel + "/") + " " + (files.length === 0 ? "(empty)" : shown));
    }
    if (depth >= DEPTH) return;
    for (const name of folders) walk(path.join(dir, name), rel === "" ? name : rel + "/" + name, depth + 1);
  };
  walk(root, "", 0);
  if (more) lines.push("… more folders not listed");
  return lines;
}

/** The section for a prompt; null for a folder with nothing in it yet. */
export function layoutSection(root: string): string | null {
  const lines = projectLayout(root);
  return lines.length === 0 ? null : "# Project layout now (keep to it; one place for each kind of file)\n" + lines.join("\n");
}
