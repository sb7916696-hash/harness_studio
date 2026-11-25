#!/usr/bin/env node
/**
 * Secrets scan (F15). No network. Scans the files git tracks (or an explicit list) for credential shapes and exits 1
 * when it finds one. Test fixtures and docs are allowlisted by path; a single line can opt out with `secret-scan: allow`.
 *
 *   node scripts/check-secrets.mjs                 scan `git ls-files`
 *   node scripts/check-secrets.mjs --files a b c   scan exactly these files (tests, pre-commit)
 *
 * Findings print the file, line and rule only, never the matched text.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RULES = [
  { id: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-style-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { id: "stripe-live-key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/ },
  { id: "google-api-key", re: /AIza[A-Za-z0-9_-]{35}/ },
  { id: "aws-access-key-id", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { id: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: "github-fine-grained-token", re: /\bgithub_pat_[A-Za-z0-9_]{30,}/ },
  { id: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{16,}/ },
  { id: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { id: "huggingface-token", re: /\bhf_[A-Za-z0-9]{34,}/ },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/ },
  { id: "url-with-password", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"<>]+:(?!\$\{|<|\*|x{3}|password|pass\b|secret)[^\s/@'"<>]{6,}@[A-Za-z0-9.-]+/i },
  {
    id: "assigned-secret",
    re: /\b(?:api[_-]?key|secret|token|passw(?:or)?d|auth[_-]?token)["']?\s*[:=]\s*["']([A-Za-z0-9_\-+/=.]{20,})["']/i,
    value: 1,
  },
];

/** Paths where credential-looking strings are expected (fake fixtures, docs about redaction). */
export const ALLOWLIST_PATHS = [
  /(^|\/)tests?\//,
  /(^|\/)__tests__\//,
  /(^|\/)fixtures?\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test-support\//,
  /^docs\//,
  /(^|\/)package-lock\.json$/,
  /^scripts\/check-secrets\.mjs$/,
  /^packages\/server\/src\/vault\/secret-patterns\.ts$/,
];

const PLACEHOLDER = /example|sample|placeholder|dummy|fake|redacted|your[_-]|changeme|x{6,}|\*{4,}|<[^>]*>|\$\{|%[A-Z_]+%|0{8,}|1234567/i;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|7z|woff2?|ttf|otf|gguf|bin|onnx|pt|safetensors|sqlite|db|mp[34]|wav|webm|exe|dll)$/i;
const MAX_BYTES = 2 * 1024 * 1024;

export function isAllowlisted(file) {
  const p = file.replace(/[\\]/g, "/");
  return ALLOWLIST_PATHS.some((re) => re.test(p));
}

/** Findings for one text: [{ line, rule }]. */
export function scanText(text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 4000 || line.includes("secret-scan: allow")) continue;
    for (const rule of RULES) {
      const m = rule.re.exec(line);
      if (m === null) continue;
      const value = rule.value !== undefined ? m[rule.value] : m[0];
      if (PLACEHOLDER.test(value) || (rule.value !== undefined && /^[a-z]+(?:[A-Z][a-z]+)+$/.test(value))) continue;
      findings.push({ line: i + 1, rule: rule.id });
      break;
    }
  }
  return findings;
}

export function scanFiles(files, root = process.cwd()) {
  const out = [];
  for (const file of files) {
    if (isAllowlisted(file) || BINARY_EXT.test(file)) continue;
    const abs = path.resolve(root, file);
    let text;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue; // binary
      text = buf.toString("utf8");
    } catch {
      continue; // deleted or unreadable: nothing to scan
    }
    for (const f of scanText(text)) out.push({ file: file.replace(/[\\]/g, "/"), ...f });
  }
  return out;
}

function trackedFiles(root) {
  const raw = execFileSync("git", ["ls-files", "-z", "--cached"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return raw.toString("utf8").split("\0").filter(Boolean);
}

export function main(argv = process.argv.slice(2), root = process.cwd()) {
  const i = argv.indexOf("--files");
  const files = i >= 0 ? argv.slice(i + 1) : trackedFiles(root);
  const findings = scanFiles(files, root);
  for (const f of findings) console.error(`${f.file}:${f.line}  possible secret (${f.rule})`);
  if (findings.length > 0) {
    console.error(`check-secrets: ${findings.length} possible secret(s). Remove them, or add 'secret-scan: allow' on a line that is a known fake.`);
    return 1;
  }
  console.log(`check-secrets: ${files.length} files scanned, nothing found.`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
