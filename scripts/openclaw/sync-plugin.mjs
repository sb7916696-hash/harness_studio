#!/usr/bin/env node
/**
 * Syncs the vci-router OpenClaw plugin from this repo (openclaw-plugin/vci-router, the single source of truth)
 * into an OpenClaw checkout's extensions/vci-router, then verifies the copy by hashing both sides.
 *
 *   node scripts/openclaw/sync-plugin.mjs [openclaw-dir]
 *
 * The checkout comes from the argument, else OPENCLAW_DIR, else C:/REA-ClaudeCode/openclaw-main/openclaw-main.
 * The target's node_modules is never read, copied, changed or deleted. Files in the target that are not in the
 * source are removed (so the target is an exact copy apart from node_modules).
 * See docs/engineering/STACK.md for the one pnpm-lock.yaml importer entry the checkout needs.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const PLUGIN_SOURCE = path.join(repoRoot, "openclaw-plugin", "vci-router");
export const DEFAULT_OPENCLAW_DIR = "C:/REA-ClaudeCode/openclaw-main/openclaw-main";
const SKIP = new Set(["node_modules"]);

/** Relative (posix) paths of every file under `dir`, skipping node_modules. */
function listFiles(dir, rel = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const r = rel === "" ? entry.name : rel + "/" + entry.name;
    if (entry.isDirectory()) out.push(...listFiles(dir, r));
    else if (entry.isFile()) out.push(r);
  }
  return out.sort();
}

const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** One digest of all (path, content hash) pairs. */
export function hashTree(dir) {
  const files = listFiles(dir);
  const h = createHash("sha256");
  for (const f of files) h.update(f + "\0" + sha(path.join(dir, f)) + "\n");
  return { digest: h.digest("hex"), files: files.length };
}

export function resolveOpenClawDir(arg) {
  return path.resolve(arg ?? process.env.OPENCLAW_DIR ?? DEFAULT_OPENCLAW_DIR);
}

export function syncPlugin(openclawDir, log = console.log) {
  const target = path.join(openclawDir, "extensions", "vci-router");
  if (!fs.existsSync(PLUGIN_SOURCE)) throw new Error("Plugin source missing: " + PLUGIN_SOURCE);
  if (!fs.existsSync(path.join(openclawDir, "extensions"))) throw new Error("Not an OpenClaw checkout (no extensions folder): " + openclawDir);
  const src = listFiles(PLUGIN_SOURCE);
  const dst = new Set(listFiles(target));
  let copied = 0;
  let removed = 0;
  for (const f of src) {
    const from = path.join(PLUGIN_SOURCE, f);
    const to = path.join(target, f);
    if (dst.has(f) && sha(from) === sha(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied++;
  }
  const keep = new Set(src);
  for (const f of dst) {
    if (keep.has(f)) continue;
    fs.rmSync(path.join(target, f), { force: true });
    removed++;
  }
  const a = hashTree(PLUGIN_SOURCE);
  const b = hashTree(target);
  const ok = a.digest === b.digest;
  log(`vci-router sync: ${PLUGIN_SOURCE} -> ${target}: ${copied} copied, ${removed} removed, ${src.length - copied} already identical`);
  log(`vci-router verify: source ${a.digest.slice(0, 16)} (${a.files} files), target ${b.digest.slice(0, 16)} (${b.files} files): ${ok ? "IDENTICAL" : "MISMATCH"}`);
  const lock = path.join(openclawDir, "pnpm-lock.yaml");
  if (fs.existsSync(lock) && !/^ {2}extensions\/vci-router:/m.test(fs.readFileSync(lock, "utf8"))) {
    log("WARNING: pnpm-lock.yaml has no `extensions/vci-router:` importer entry; add it (docs/engineering/STACK.md).");
  }
  if (!ok) throw new Error("vci-router sync verification failed");
  return { target, copied, removed, digest: a.digest, files: a.files };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    syncPlugin(resolveOpenClawDir(process.argv[2]));
  } catch (err) {
    console.error("sync-plugin: " + err.message);
    process.exit(1);
  }
}
