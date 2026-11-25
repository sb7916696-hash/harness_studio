/**
 * The documented memory hierarchy and `#` quick memory (public "memory" docs):
 * user memory, then each parent folder's memory from the top down, then the
 * project's, then the private `.local` files, so the more specific text comes
 * last. A folder's `AGENTS.md` is used, or its `CLAUDE.md` when it has none;
 * `AGENTS.local.md` / `CLAUDE.local.md` sit beside it. Imports are expanded by
 * `loadMemoryFile`'s rules (`expandMemoryText`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandMemoryText } from "./memory-files.js";

export type MemoryScope = "user" | "ancestor" | "project" | "local";

export interface MemoryHierarchy {
  /** every file that went in, lowest priority first */
  files: Array<{ path: string; scope: MemoryScope }>;
  expanded: string;
  warnings: string[];
}

const MAX_TOTAL_CHARS = 150_000;

export function loadMemoryHierarchy(workspaceRoot: string, userHome = os.homedir()): MemoryHierarchy {
  const picks: Array<{ path: string; scope: MemoryScope }> = [];
  const firstExisting = (...names: string[]): string | null => names.find((n) => fs.existsSync(n)) ?? null;
  const user = firstExisting(path.join(userHome, ".harness", "AGENTS.md"), path.join(userHome, ".claude", "CLAUDE.md"));
  if (user !== null) picks.push({ path: user, scope: "user" });

  const root = path.resolve(workspaceRoot);
  const chain: string[] = [];
  for (let dir = root; ; dir = path.dirname(dir)) {
    chain.unshift(dir);
    if (path.dirname(dir) === dir) break;
  }
  for (const dir of chain) {
    const isProject = dir === root;
    if (!isProject && path.resolve(dir) === path.resolve(userHome)) continue;
    const main = firstExisting(path.join(dir, "AGENTS.md"), path.join(dir, "CLAUDE.md"));
    if (main !== null) picks.push({ path: main, scope: isProject ? "project" : "ancestor" });
    const local = firstExisting(path.join(dir, "AGENTS.local.md"), path.join(dir, "CLAUDE.local.md"));
    if (local !== null) picks.push({ path: local, scope: "local" });
  }
  // private local files go last of all, whichever folder they sit in
  picks.sort((a, b) => Number(a.scope === "local") - Number(b.scope === "local"));

  const parts: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  for (const pick of picks) {
    const text = expandMemoryText(pick.path, warnings);
    if (text === null || text === "") continue;
    total += text.length;
    parts.push(picks.length > 1 ? "<!-- " + pick.scope + " memory: " + pick.path + " -->\n" + text : text);
    if (total > MAX_TOTAL_CHARS) {
      parts.push("<!-- [memory block truncated at 150kB boundary] -->");
      break;
    }
  }
  return { files: picks, expanded: parts.join("\n\n"), warnings };
}

/**
 * `# note` quick memory: appends a bullet to the right memory file, creating it if needed.
 * "project" -> AGENTS.md (or an existing CLAUDE.md), "local" -> AGENTS.local.md,
 * "user" -> ~/.harness/AGENTS.md.
 */
export function addQuickMemory(opts: { workspaceRoot: string; text: string; scope?: "project" | "local" | "user"; userHome?: string }): { file: string; created: boolean } {
  const scope = opts.scope ?? "project";
  const root = path.resolve(opts.workspaceRoot);
  const home = opts.userHome ?? os.homedir();
  let file: string;
  if (scope === "user") file = path.join(home, ".harness", "AGENTS.md");
  else if (scope === "local") file = path.join(root, fs.existsSync(path.join(root, "CLAUDE.local.md")) ? "CLAUDE.local.md" : "AGENTS.local.md");
  else file = !fs.existsSync(path.join(root, "AGENTS.md")) && fs.existsSync(path.join(root, "CLAUDE.md")) ? path.join(root, "CLAUDE.md") : path.join(root, "AGENTS.md");
  const created = !fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const note = opts.text.trim().replace(/^#+\s*/, "").replace(/\s*\r?\n\s*/g, " ");
  const prior = created ? "" : fs.readFileSync(file, "utf-8");
  const sep = prior === "" || prior.endsWith("\n") ? "" : "\n";
  fs.appendFileSync(file, sep + "- " + note + "\n", "utf-8");
  return { file, created };
}
