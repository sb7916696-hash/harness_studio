// Run: node --test scripts/check-secrets.test.mjs   (no network, no process besides this one)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isAllowlisted, main, scanFiles, scanText } from "./check-secrets.mjs";

// Built at runtime so this file itself holds no secret-shaped literal.
const ANT = "sk-" + "ant-" + "api03-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const AWS = "AKIA" + "Q3XJ7KLMNPRSTUVW";

function tmpWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test("a planted Anthropic key fails, and the report never prints the key", () => {
  const dir = tmpWith({ "src/a.ts": `const k = "${ANT}";\n` });
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(String(m));
  try {
    assert.equal(main(["--files", "src/a.ts"], dir), 1);
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((e) => e.includes("src/a.ts:1")));
  assert.ok(!errors.join("\n").includes(ANT));
});

test("clean files pass; fixtures, docs and marked lines are allowlisted", () => {
  const dir = tmpWith({
    "src/ok.ts": "export const x = 1;\n",
    "tests/fx.ts": `const k = "${ANT}";\n`,
    "docs/a.md": `${AWS}\n`,
    "src/marked.ts": `const k = "${ANT}"; // secret-scan: allow\n`,
  });
  assert.deepEqual(scanFiles(["src/ok.ts", "tests/fx.ts", "docs/a.md", "src/marked.ts"], dir), []);
  assert.ok(isAllowlisted("packages/server/tests/x.test.ts"));
  assert.ok(!isAllowlisted("packages/server/src/x.ts"));
});

test("each rule family fires, placeholders do not", () => {
  assert.equal(scanText(`id = ${AWS}`)[0]?.rule, "aws-access-key-id");
  assert.equal(scanText("-----BEGIN RSA PRIVATE KEY-----")[0]?.rule, "private-key-block");
  assert.equal(scanText(`api_key = "abcdEFGH1234ijklMNOP5678"`)[0]?.rule, "assigned-secret");
  assert.equal(scanText(`api_key = "your-api-key-goes-here-1234"`).length, 0);
  assert.equal(scanText("const url = 'postgres://app:S3cretPass99@db.internal'")[0]?.rule, "url-with-password");
  assert.equal(scanText("http://user:${PASSWORD}@host").length, 0);
});
