/**
 * A full copy of the project folder, taken before any agent may change it with its own tools,
 * and the true list of what changed afterwards.
 *
 * Why: on 2026-11-07 a CLI agent given a task with its own tools deleted the user's project files,
 * and Harness-Studio then said "nothing on your computer changed". A CLI's own edits skip Harness-Studio's
 * per-call checkpoints, so the whole folder is copied first, and the report after the run is
 * made by comparing the folder with that copy, never written as a stock sentence.
 *
 * The copy is kept OUTSIDE the project (`~/.harness/data/snapshots/<folder>/<id>/`): an agent
 * that deletes "everything in the folder" would delete a copy kept inside it too.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Folders that are rebuilt, huge, or not the user's work: not copied, not compared. */
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", ".cache", "__pycache__", ".venv", "venv", ".harness", ".harness-snapshots", "target", ".gradle"]);
const MAX_FILES = 20_000;
const MAX_BYTES = 500 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface SnapshotFile {
  sha256: string;
  size: number;
}

export interface Snapshot {
  id: string;
  root: string;
  at: number;
  /** Where the copy is. */
  dir: string;
  /** Relative path (forward slashes) → content hash. */
  files: Record<string, SnapshotFile>;
  /** Files left out (too big, unreadable), with why. */
  skipped: Record<string, string>;
}

export interface FolderDiff {
  added: string[];
  removed: string[];
  modified: string[];
}

export class SnapshotTooLarge extends Error {}

function snapshotsHome(): string {
  return process.env.HARNESS_SNAPSHOT_DIR ?? path.join(os.homedir(), ".harness", "data", "snapshots");
}

function walk(root: string, visit: (rel: string, abs: string, size: number) => void): void {
  const stack = [""];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel === "" ? e.name : rel + "/" + e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(childRel);
      } else if (e.isFile()) {
        const abs = path.join(root, childRel);
        let size = 0;
        try {
          size = fs.statSync(abs).size;
        } catch { /* gone meanwhile */ }
        visit(childRel, abs, size);
      }
    }
  }
}

function hashFile(abs: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
}

/** The folder's files as they are now: relative path → hash. */
export function scanFolder(root: string): { files: Record<string, SnapshotFile>; skipped: Record<string, string> } {
  const files: Record<string, SnapshotFile> = {};
  const skipped: Record<string, string> = {};
  let count = 0;
  let bytes = 0;
  walk(root, (rel, abs, size) => {
    if (++count > MAX_FILES) throw new SnapshotTooLarge("more than " + MAX_FILES + " files");
    if (size > MAX_FILE_BYTES) {
      skipped[rel] = "larger than 50 MB";
      return;
    }
    bytes += size;
    if (bytes > MAX_BYTES) throw new SnapshotTooLarge("more than 500 MB");
    try {
      files[rel] = { sha256: hashFile(abs), size };
    } catch (e) {
      skipped[rel] = "unreadable: " + (e as Error).message;
    }
  });
  return { files, skipped };
}

/** Copies the folder before an agent may touch it. Throws SnapshotTooLarge when it can't. */
export function takeSnapshot(root: string): Snapshot {
  const { files, skipped } = scanFolder(root);
  const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomUUID().slice(0, 6);
  const folderKey = path.basename(root).replace(/[^\w.-]+/g, "_") + "-" + crypto.createHash("sha1").update(path.resolve(root)).digest("hex").slice(0, 8);
  const dir = path.join(snapshotsHome(), folderKey, id);
  for (const rel of Object.keys(files)) {
    const target = path.join(dir, "files", rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, rel), target);
  }
  const snap: Snapshot = { id, root: path.resolve(root), at: Date.now(), dir, files, skipped };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(snap, null, 2));
  return snap;
}

/** What is different in the folder now, compared with the copy. */
export function diffSnapshot(snap: Snapshot): FolderDiff {
  const now = scanFolder(snap.root).files;
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [rel, f] of Object.entries(now)) {
    const before = snap.files[rel];
    if (before === undefined) {
      if (snap.skipped[rel] === undefined) added.push(rel);
    } else if (before.sha256 !== f.sha256) modified.push(rel);
  }
  for (const rel of Object.keys(snap.files)) if (now[rel] === undefined) removed.push(rel);
  return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
}

/** Puts every copied file back and removes files added since (the user's "undo"). */
export function restoreSnapshot(snap: Snapshot): FolderDiff {
  const diff = diffSnapshot(snap);
  for (const rel of [...diff.removed, ...diff.modified]) {
    const target = path.join(snap.root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(snap.dir, "files", rel), target);
  }
  for (const rel of diff.added) fs.rmSync(path.join(snap.root, rel), { force: true });
  return diff;
}

export function loadSnapshot(dir: string): Snapshot {
  return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Snapshot;
}

/** The plain report shown after the run: made from the comparison, never a stock sentence. */
export function describeChanges(who: string, snap: Snapshot, diff: FolderDiff): string {
  const total = diff.added.length + diff.removed.length + diff.modified.length;
  const list = (label: string, items: string[]) => (items.length === 0 ? [] : [label + " (" + items.length + "): " + items.slice(0, 15).join(", ") + (items.length > 15 ? ", …" : "")]);
  if (total === 0) return "Harness-Studio compared the folder with the copy taken before " + who + " ran: no file was added, removed or changed.";
  return [
    "Harness-Studio compared the folder with the copy taken before " + who + " ran (snapshot " + snap.id + "):",
    ...list("Added", diff.added),
    ...list("Removed", diff.removed),
    ...list("Changed", diff.modified),
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Text diffs for the continuity payload (what the next executor is shown of the work so far)
// ---------------------------------------------------------------------------------------------

const MAX_DIFF_FILE_BYTES = 200 * 1024;
const MAX_DIFF_LINES = 400;

/**
 * A small unified-style diff of two texts: the common head and tail are cut away and the changed middle is shown as -/+ lines
 * (no LCS: exact for one contiguous edit, a coarser but still correct "replace this block" for several). Null `before` = new file.
 */
export function textDiff(before: string | null, after: string | null): string {
  const a = before === null ? [] : before.split("\n");
  const b = after === null ? [] : after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const out = ["@@ -" + (head + 1) + "," + removed.length + " +" + (head + 1) + "," + added.length + " @@", ...removed.map((l) => "-" + l), ...added.map((l) => "+" + l)];
  return out.length > MAX_DIFF_LINES ? [...out.slice(0, MAX_DIFF_LINES), "[diff truncated: " + (out.length - MAX_DIFF_LINES) + " more lines]"].join("\n") : out.join("\n");
}

const readText = (file: string): string | null | "binary" => {
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_DIFF_FILE_BYTES) return "binary";
    const buf = fs.readFileSync(file);
    return buf.includes(0) ? "binary" : buf.toString("utf8");
  } catch {
    return null;
  }
};

/** One diff per file that differs from the snapshot copy (added, removed, modified), read from the copy and the folder as they are now. */
export function snapshotDiffs(snap: Snapshot): Array<{ path: string; diff: string }> {
  const d = diffSnapshot(snap);
  const out: Array<{ path: string; diff: string }> = [];
  const note = (rel: string, kind: string): string => kind + " " + rel + " (binary or larger than " + MAX_DIFF_FILE_BYTES / 1024 + " KB: content not shown)";
  for (const rel of d.added) {
    const now = readText(path.join(snap.root, rel));
    out.push({ path: rel, diff: now === "binary" ? note(rel, "added") : "added file\n" + textDiff(null, now) });
  }
  for (const rel of d.removed) out.push({ path: rel, diff: "deleted file" });
  for (const rel of d.modified) {
    const was = readText(path.join(snap.dir, "files", rel));
    const now = readText(path.join(snap.root, rel));
    out.push({ path: rel, diff: was === "binary" || now === "binary" ? note(rel, "modified") : textDiff(was, now) });
  }
  return out;
}

/**
 * Diffs of the files a routed turn changed, from the harness's own checkpoints (session/verify-turn.ts checkpointDiffs supplies the
 * rows): `blob(sha)` returns the bytes the file had BEFORE the write, `absent` means it did not exist.
 */
export function diffAgainstBefore(rel: string, abs: string, before: { absent: true } | { sha: string; read: () => Buffer | null }): { path: string; diff: string } {
  const now = readText(abs);
  if ("absent" in before) return { path: rel, diff: now === "binary" ? "added " + rel + " (binary or large: content not shown)" : "added file\n" + textDiff(null, now) };
  const buf = before.read();
  const was = buf === null ? null : buf.includes(0) || buf.length > MAX_DIFF_FILE_BYTES ? "binary" : buf.toString("utf8");
  if (was === null) return { path: rel, diff: "changed " + rel + " (the copy from before the change is not available)" };
  if (was === "binary" || now === "binary") return { path: rel, diff: "modified " + rel + " (binary or large: content not shown)" };
  if (now === null) return { path: rel, diff: "deleted file" };
  return { path: rel, diff: textDiff(was, now) };
}
