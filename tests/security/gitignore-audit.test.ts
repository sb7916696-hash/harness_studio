/**
 * S12 — repository hygiene: no database, vault, `.env` or log artifact can be
 * committed. The audit copies the real `.gitignore` into a scratch repository
 * and asks git itself which artifacts it would track, then scans the live tree.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./_helpers.js";

const IGNORED = [
  ".env",
  ".env.local",
  ".env.production",
  "vault.enc",
  "harness.db",
  "harness.db-wal",
  "harness.db-shm",
  "harness.db-journal",
  "logs/harness.log",
  "app.log",
  ".harness/settings.local.json",
  ".harness/cache/index.json",
  ".harness/spill/turn-1.txt",
];

const TRACKED = [".gitignore", ".env.example", ".env.sample"];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Walks the real repository, skipping build output and dependencies. */
function scanRepo(root: string): string[] {
  const skip = new Set(["node_modules", "dist", "coverage", ".git", ".harness"]);
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      const rel = path.relative(root, path.join(dir, entry.name)).replace(/\\/g, "/");
      const base = entry.name;
      if (
        /\.(?:db|db-wal|db-shm|db-journal|enc|log)$/i.test(base) ||
        (/^\.env(?:\.|$)/.test(base) && base !== ".env.example" && base !== ".env.sample")
      ) {
        hits.push(rel);
      }
    }
  };
  walk(root);
  return hits;
}

describe("S12 gitignore audit", () => {
  it("keeps runtime/secrets artifacts out of the real tree", () => {
    // A file git ignores cannot be committed, whatever is lying around on this machine.
    const hits = scanRepo(repoRoot).filter((rel) => !gitAvailable() || spawnSync("git", ["check-ignore", "--quiet", rel], { cwd: repoRoot }).status !== 0);
    expect(hits, "committable secret/runtime artifacts found: " + hits.join(", ")).toEqual([]);
  });

  it("declares every protected pattern in .gitignore", () => {
    const ignore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf-8");
    const lines = ignore.split(/\r?\n/).map((line) => line.trim());
    for (const pattern of [
      ".env*",
      "!.env.example",
      "vault.enc",
      "*.enc",
      "*.db",
      "*.db-wal",
      "*.db-shm",
      "*.log",
      "logs/",
      ".harness/settings.local.json",
      ".harness/cache/",
      ".harness/spill/",
    ]) {
      expect(lines, ".gitignore is missing " + pattern).toContain(pattern);
    }
  });

  it.skipIf(!gitAvailable())("lets git itself decide in a scratch repository", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-gitignore-"));
    try {
      fs.copyFileSync(path.join(repoRoot, ".gitignore"), path.join(root, ".gitignore"));
      for (const rel of [...IGNORED, ...TRACKED]) {
        // `.gitignore` itself is the copied rule file — never overwrite it.
        if (rel === ".gitignore") continue;
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, rel.endsWith(".db") ? "SQLite format 3\0" : "placeholder\n");
      }

      git(root, ["init", "-q"]);
      git(root, ["add", "-A"]);
      const tracked = git(root, ["ls-files"]).split(/\r?\n/).filter((line) => line.length > 0).sort();

      for (const rel of IGNORED) {
        expect(tracked, rel + " would be committed").not.toContain(rel);
        const ignored = spawnSync("git", ["check-ignore", "--quiet", rel, "--"], { cwd: root });
        expect(ignored.status, rel + " is not ignored by git").toBe(0);
      }
      for (const rel of TRACKED) {
        expect(tracked, rel + " is unexpectedly ignored").toContain(rel);
      }

      // A plain `git status` after staging must not surface protected files.
      const status = git(root, ["status", "--porcelain"]);
      const statusPaths = status
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => line.slice(3).trim());
      for (const rel of IGNORED) expect(statusPaths, rel + " appears in git status").not.toContain(rel);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
