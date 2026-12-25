#!/usr/bin/env node
/**
 * Builds the Windows download: release/harness-studio-win-x64.zip and its .sha256, and harness-studio-win-x64-update.zip: the same
 * without Node.js and the libraries, for an update of an installation that has the very same ones ("base" in its mark says which).
 *
 *   Harness-Studio\
 *     app\        the program (publish/harness-studio, assembled from the workspace builds) with the libraries it needs
 *     runtime\    Node.js, so that nothing has to be installed first
 *     bin\        harness-studio.cmd and harness.cmd, the folder that goes on the user's PATH
 *
 * The libraries are copied from this repository's own node_modules (what package-lock.json pins and the tests ran with), and only those
 * the program really loads. Nothing of the person who builds it goes in: no settings, skills, keys or MCP servers; the last step looks
 * for them and stops the build if there are any.
 *
 * Run after `npm run build`:  node scripts/release/build-windows.mjs
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkgDir = path.join(root, "publish", "harness-studio");
const outDir = path.join(root, "release");
const stage = path.join(outDir, "stage", "Harness-Studio");
const app = path.join(stage, "app");
const zip = path.join(outDir, "harness-studio-win-x64.zip");
const stop = (message) => { console.error("build-windows: " + message); process.exit(1); };
if (process.platform !== "win32" || process.arch !== "x64") stop("this builds the Windows x64 package and has to run there.");

fs.rmSync(path.join(outDir, "stage"), { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });

// 1. The program.
execFileSync(process.execPath, [path.join(pkgDir, "scripts", "build-package.mjs")], { stdio: "inherit" });
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
for (const part of ["bin", "dist", "LICENSE", "THIRD_PARTY_NOTICES.md"]) fs.cpSync(path.join(pkgDir, part), path.join(app, part), { recursive: true });
fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: "module" }, null, 2) + "\n");

// 2. The libraries: every package the program names in an import, and what those need in turn.
const builtin = new Set(builtinModules);
const nameOf = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
const wanted = new Map();
const IMPORTS = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire(?:\.resolve)?\s*\(\s*|\.resolve\(\s*)["']([^"'./][^"']*)["']/g;
(function scan(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (file !== path.join(app, "dist", "web")) scan(file); continue; }
    if (!/\.[cm]?js$/.test(entry.name)) continue;
    for (const [, spec] of fs.readFileSync(file, "utf8").matchAll(IMPORTS)) {
      const name = nameOf(spec);
      if (/^[@a-z0-9][\w.@/-]*$/i.test(name) && !spec.startsWith("node:") && !builtin.has(name)) wanted.set(name, path.relative(app, file));
    }
  }
})(path.join(app, "dist"));

const declared = new Set([...Object.keys(pkg.dependencies), ...Object.keys(pkg.optionalDependencies)]);
const copied = new Map();
const missing = [];
/** Where Node would find `name` from `from`, inside this repository. */
function locate(name, from) {
  for (let dir = from; dir.startsWith(root); dir = path.dirname(dir)) {
    const at = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(at, "package.json"))) return at;
  }
  return null;
}
const fits = (doc) => (doc.os === undefined || doc.os.includes("win32") || doc.os.some((o) => o.startsWith("!") && o !== "!win32")) && (doc.cpu === undefined || doc.cpu.includes("x64") || doc.cpu.some((c) => c.startsWith("!") && c !== "!x64"));
const SKIP = /(?:\.map|\.d\.[cm]?ts|\.tsbuildinfo|\.pdb|\.obj|\.iobj|\.ipdb|\.lib|\.exp|\.o)$/i;
const SKIP_DIRS = new Set([".github", ".vscode", ".claude", ".cursor", ".idea", "node_modules", ".bin"]);
/** What an installed native module keeps from other systems. */
const OTHER_SYSTEM = /(?:^|[\\/])(?:prebuilds|bin)[\\/](?:darwin|linux|android|freebsd|win32-(?:arm64|ia32))[\w.-]*(?:[\\/]|$)/i;
function copyPackage(at) {
  const rel = path.relative(root, at);
  if (!rel.startsWith("node_modules")) stop("a library outside the top node_modules is not handled: " + rel);
  fs.cpSync(at, path.join(app, rel), {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const inside = path.relative(at, src);
      return inside === "" || !(SKIP.test(src) || OTHER_SYSTEM.test(inside) || inside.split(path.sep).some((p) => SKIP_DIRS.has(p)));
    },
  });
}
function add(name, from, optional, by) {
  const at = locate(name, from);
  if (at === null) { if (!optional) missing.push(name + " (needed by " + by + ")"); return; }
  if (copied.has(at)) return;
  const doc = JSON.parse(fs.readFileSync(path.join(at, "package.json"), "utf8"));
  if (optional && !fits(doc)) return;
  copied.set(at, { name, version: doc.version, license: typeof doc.license === "string" ? doc.license : (doc.license?.type ?? doc.licenses?.map((l) => l.type).join(" OR ") ?? "see package") });
  copyPackage(at);
  const optionalPeers = new Set(Object.entries(doc.peerDependenciesMeta ?? {}).filter(([, m]) => m.optional).map(([n]) => n));
  for (const dep of Object.keys(doc.dependencies ?? {})) if (!(dep in (doc.optionalDependencies ?? {}))) add(dep, at, false, name);
  for (const dep of Object.keys(doc.optionalDependencies ?? {})) add(dep, at, true, name);
  for (const dep of Object.keys(doc.peerDependencies ?? {})) if (!optionalPeers.has(dep)) add(dep, at, true, name);
}
for (const name of [...wanted.keys(), ...declared].sort()) add(name, root, !(name in pkg.dependencies), wanted.get(name) ?? "package.json");
if (missing.length > 0) stop("not installed here: " + missing.join(", ") + ". Run npm ci.");
const undeclared = [...wanted.keys()].filter((n) => !declared.has(n) && locate(n, root) !== null);
if (undeclared.length > 0) console.log("build-windows: also loaded, not in publish/harness-studio/package.json: " + undeclared.join(", "));

// 3. Node.js itself, with its licence.
const runtime = path.join(stage, "runtime");
fs.mkdirSync(runtime, { recursive: true });
fs.copyFileSync(process.execPath, path.join(runtime, "node.exe"));
const nodeLicense = [path.join(path.dirname(process.execPath), "LICENSE"), path.join(root, "scripts", "release", "NODE-LICENSE")].find((f) => fs.existsSync(f));
if (nodeLicense !== undefined) fs.copyFileSync(nodeLicense, path.join(runtime, "LICENSE"));
else fs.writeFileSync(path.join(runtime, "LICENSE.txt"), "Node.js " + process.version + " is distributed under the MIT licence and the licences of the libraries in it:\nhttps://github.com/nodejs/node/blob/" + process.version + "/LICENSE\n");

// 4. The commands, and the mark the installer and uninstaller know this folder by.
fs.mkdirSync(path.join(stage, "bin"));
const crlf = (text) => text.replace(/\r?\n/g, "\r\n");
for (const name of ["harness-studio.cmd", "harness.cmd"]) fs.writeFileSync(path.join(stage, "bin", name), crlf(fs.readFileSync(path.join(root, "scripts", "release", name), "utf8")));
/** What rarely changes: a fingerprint of every file in it, and how much there is. */
const BASE = ["runtime", "app/node_modules"];
const base = { sha256: crypto.createHash("sha256"), files: 0, bytes: 0 };
for (const part of BASE) (function each(dir) {
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isDirectory()) { each(file); continue; }
    const data = fs.readFileSync(file);
    base.files += 1;
    base.bytes += data.length;
    base.sha256.update(path.relative(stage, file).replaceAll("\\", "/") + "\0" + crypto.createHash("sha256").update(data).digest("hex") + "\n");
  }
})(path.join(stage, part));
fs.writeFileSync(path.join(stage, "harness-studio.install.json"), JSON.stringify({ app: "harness-studio", version: pkg.version, node: process.version, base: { sha256: base.sha256.digest("hex"), files: base.files, bytes: base.bytes } }, null, 2) + "\n");
fs.writeFileSync(path.join(app, "LIBRARIES.txt"), crlf([...copied.values()].map((c) => `${c.name} ${c.version}: ${c.license}`).sort().join("\n") + "\n"));

// 5. Nothing personal: no data folder, no key, no name or folder of whoever built it.
const personal = [os.userInfo().username, os.homedir(), os.homedir().replace(/\\/g, "/"), os.homedir().replace(/\\/g, "\\\\"), root, root.replace(/\\/g, "/"), root.replace(/\\/g, "\\\\")].filter((s) => s.length > 4 && !/^(?:runneradmin|admin|user|runner)$/i.test(s));
const SECRET = /\bsk-(?:ant-|proj-|or-v1-)[A-Za-z0-9_-]{24,}|\bgsk_[A-Za-z0-9]{30,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bAIza[0-9A-Za-z_-]{33,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\s*\n[A-Za-z0-9+/]{40}/;
const found = [];
let files = 0;
(function look(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const rel = path.relative(stage, file);
    if (entry.isDirectory()) {
      if ([".harness", ".claude", ".openclaw-harness-state"].includes(entry.name)) found.push(rel + " (a personal folder)");
      look(file);
      continue;
    }
    files += 1;
    if (/^(?:vault\.enc|api-token|harness\.db.*|settings\.local\.json|\.env.*)$/.test(entry.name)) found.push(rel + " (a data file)");
    if (/\.(?:exe|dll|node|wasm|ttf|woff2?|png|ico|gz)$/i.test(entry.name) || fs.statSync(file).size > 20_000_000) continue;
    const text = fs.readFileSync(file, "utf8");
    if (SECRET.test(text)) found.push(rel + " (looks like a key)");
    const who = personal.find((p) => new RegExp("(?<![a-z0-9])" + p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![a-z0-9])", "i").test(text));
    if (who !== undefined) found.push(rel + " (names the computer it was built on)");
  }
})(stage);
if (found.length > 0) stop("these must not be shipped:\n  " + found.slice(0, 20).join("\n  "));

// 6. The zips and their checksums. Windows' own tar writes zip files, and quickly.
function pack(file, parts) {
  fs.rmSync(file, { force: true });
  execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", file, "-C", path.dirname(stage), ...parts], { stdio: "inherit" });
  const sum = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  fs.writeFileSync(file + ".sha256", sum + "  " + path.basename(file) + "\n");
  return sum;
}
const hash = pack(zip, ["Harness-Studio"]);
const small = zip.replace(/\.zip$/, "-update.zip");
pack(small, ["bin", "harness-studio.install.json", ...fs.readdirSync(app).filter((name) => name !== "node_modules").map((name) => "app/" + name)].map((part) => "Harness-Studio/" + part));
console.log(`build-windows: the update alone is ${(fs.statSync(small).size / 1e6).toFixed(1)} MB`);
console.log(`build-windows: ${pkg.version}, ${files} files, ${copied.size} libraries, ${(fs.statSync(zip).size / 1e6).toFixed(0)} MB\n${zip}\nsha256 ${hash}`);
