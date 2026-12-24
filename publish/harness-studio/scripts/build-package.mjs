#!/usr/bin/env node
/**
 * Assembles the publishable `harness-studio` package from the workspace builds.
 *
 *   publish/harness-studio/dist/
 *     server/    the Fastify server (packages/server/dist)
 *     harness/   the agent loop, tools, MCP client (packages/harness/dist)
 *     providers/ the provider adapters and model catalog (packages/providers/dist)
 *     shared/    the shared DTOs (packages/shared/dist)
 *     web/       the built web UI (packages/web/dist)
 *
 * The workspace packages are private and referenced as `@harness-studio/*`. Here those imports are
 * rewritten to relative paths inside `dist/` so the single published package is self-contained; every
 * third-party module stays a normal npm dependency (see package.json). Assets the server reads at run
 * time (desktop-driver.ps1, mirage_bridge.py, cookbook.json, snapshot.json, catalogues, cues) are
 * copied with their dist folder, so `import.meta.url`-relative lookups keep working.
 *
 * Run after `npm run build` at the repo root:  node scripts/build-package.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const outRoot = path.join(pkgRoot, "dist");
const WORKSPACE_PACKAGES = ["server", "harness", "providers", "shared", "web"];

function fail(message) {
  console.error("build-package: " + message);
  process.exit(1);
}

// 1. Every workspace build must exist.
for (const name of WORKSPACE_PACKAGES) {
  const dir = path.join(repoRoot, "packages", name, "dist");
  if (!fs.existsSync(dir)) fail("missing packages/" + name + "/dist — run `npm run build` at the repo root first.");
}
if (!fs.existsSync(path.join(repoRoot, "packages", "web", "dist", "index.html"))) {
  fail("missing packages/web/dist/index.html — run `npm run build` at the repo root first.");
}
for (const rel of ["cli-catalog.json", "acp-registry.json", "openclaw/refusal-cues.json", "no-open.cjs", "connectors/cookbook.json", "benchmarks/snapshot.json", "router/desktop/desktop-driver.ps1", "router/desktop/mirage_bridge.py"]) {
  if (!fs.existsSync(path.join(repoRoot, "packages", "server", "dist", rel))) {
    fail("missing packages/server/dist/" + rel + " — run `npm run build --workspace @harness-studio/server` (the build copies it).");
  }
}

// 2. Copy the built trees (no source maps, no type declarations: they are not needed to run).
fs.rmSync(outRoot, { recursive: true, force: true });
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".map") || entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.mts") || entry.name.endsWith(".d.cts")) continue;
      fs.copyFileSync(src, dst);
    }
  }
}
for (const name of WORKSPACE_PACKAGES) copyTree(path.join(repoRoot, "packages", name, "dist"), path.join(outRoot, name));

// 3. Rewrite `@harness-studio/<name>` imports to relative paths inside dist/.
const PKG_NAMES = ["harness", "providers", "shared"];
const IMPORT_RE = new RegExp("(['\"])(@harness-studio/(?:" + PKG_NAMES.join("|") + "))(?:/([^'\"]*))?\\1", "g");
let rewritten = 0;
function rewriteFile(file, dir) {
  const before = fs.readFileSync(file, "utf8");
  const after = before.replace(IMPORT_RE, (_m, q, spec, sub) => {
    const name = spec.slice("@harness-studio/".length);
    const target = path.join(outRoot, name, sub === undefined || sub === "" ? "index.js" : sub + (sub.endsWith(".js") ? "" : ".js"));
    let rel = path.relative(dir, target).replace(/\\/g, "/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    rewritten += 1;
    return q + rel + q;
  });
  if (after !== before) fs.writeFileSync(file, after);
}
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (entry.isFile() && (p.endsWith(".js") || p.endsWith(".mjs") || p.endsWith(".cjs"))) rewriteFile(p, dir);
  }
}
for (const name of ["server", "harness", "providers", "shared"]) walk(path.join(outRoot, name));

// 4. Nothing may still import from the private workspace scope (comments may still name it). The published package
//    is named `harness-studio`, so even `@harness-studio/server` would not resolve after install.
const LEFTOVER_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']@harness-studio\//;
for (const name of ["server", "harness", "providers", "shared"]) {
  const stack = [path.join(outRoot, name)];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile() && (p.endsWith(".js") || p.endsWith(".mjs") || p.endsWith(".cjs"))) {
        if (LEFTOVER_RE.test(fs.readFileSync(p, "utf8"))) fail("a workspace import was left in " + path.relative(pkgRoot, p));
      }
    }
  }
}

// 5. Copy the Windows hidden-launcher helper used by `--background`, and the third-party notices.
const vbs = path.join(repoRoot, "scripts", "run-hidden.vbs");
if (fs.existsSync(vbs)) fs.copyFileSync(vbs, path.join(pkgRoot, "bin", "run-hidden.vbs"));
fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(pkgRoot, "LICENSE"));
const notices = path.join(repoRoot, "THIRD_PARTY_NOTICES.md");
if (fs.existsSync(notices)) fs.copyFileSync(notices, path.join(pkgRoot, "THIRD_PARTY_NOTICES.md"));

const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
console.log(`build-package: assembled dist/ (${count(outRoot)} files, ${rewritten} workspace imports rewritten)`);
