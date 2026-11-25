/** F16: redaction coverage. Secret-shaped samples are assembled at run time so this file holds no literal credential. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scrubString } from "../src/inventory/redact.js";
import { ProfileStore } from "../src/connectors/profile.js";
import { Redactor, globalRedactor } from "../src/vault/redactor.js";

const A = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5";
const HEX64 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const SAMPLES: Array<[string, string]> = [
  ["anthropic", "sk-" + "ant-api03-" + A],
  ["openai", "sk-" + "proj-" + A],
  ["google", "AIza" + "SyD" + A],
  ["aws access key", "AKIA" + "Q3XJ7KLMNPRSTUVW"],
  ["aws temp key", "ASIA" + "Q3XJ7KLMNPRSTUVW"],
  ["bearer", "Bearer " + A + A],
  ["github", "ghp_" + A + "abcdef"],
  ["github fine grained", "github_pat_" + A + "_" + A],
  ["gitlab", "glpat-" + A],
  ["slack", "xoxb-" + "123456789012-abcdefghij"],
  ["huggingface", "hf_" + A + "abcd"],
  ["npm", "npm_" + A + "abcdef"],
  ["jwt", "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fw"],
  ["stripe", "sk_" + "live_" + A],
  ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"],
  ["long hex token", "0123456789abcdef0123456789abcdef0123456789abcdef"],
];

describe("Redactor shapes", () => {
  const r = new Redactor();
  for (const [name, secret] of SAMPLES) {
    it("redacts " + name, () => {
      const out = r.redact("before " + secret + " after");
      expect(out).toContain("[REDACTED]");
      expect(out).not.toContain(secret.slice(-12));
      expect(out.startsWith("before ")).toBe(true);
    });
  }

  it("redacts key=value and header forms but keeps the label", () => {
    expect(r.redact("api_key=" + A)).toBe("api_key=[REDACTED]");
    expect(r.redact('{"token": "' + A + '"}')).toBe('{"token": "[REDACTED]"}');
    expect(r.redact("password: hunter2hunter2")).toBe("password: [REDACTED]");
    expect(r.redact("Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ=")).toBe("Authorization: Basic [REDACTED]");
    expect(r.redact("postgres://app:S3cretPass99@db.example:5432/x")).toBe("postgres://app:[REDACTED]@db.example:5432/x");
  });

  it("keeps ordinary text, short values, sha256-labelled digests and token counts", () => {
    expect(r.redact("max_tokens: 4096 and tokens: 1000000000")).toBe("max_tokens: 4096 and tokens: 1000000000");
    expect(r.redact("sha256:" + HEX64)).toBe("sha256:" + HEX64);
    expect(r.redact("sha256-" + HEX64)).toBe("sha256-" + HEX64);
    expect(r.redact("token: abc")).toBe("token: abc");
    expect(r.redact("Basic information about the project")).toBe("Basic information about the project");
  });

  it("is idempotent", () => {
    const once = r.redact("api_key=" + A + " " + "sk-" + "ant-api03-" + A);
    expect(r.redact(once)).toBe(once);
  });

  it("redactKeepingHex scrubs credentials but leaves bare hex hashes", () => {
    const text = "hash " + HEX64 + " key sk-" + "ant-api03-" + A;
    const out = r.redactKeepingHex(text);
    expect(out).toContain(HEX64);
    expect(out).not.toContain("api03");
  });

  it("scrubs a registered literal secret that has no known shape (the gateway token)", () => {
    const g = new Redactor();
    const token = "gw-" + "plain-token-value-12345";
    expect(g.redact("x " + token)).toContain(token);
    g.addSecret(token);
    expect(g.redact("x " + token + " y")).toBe("x [REDACTED] y");
    expect(globalRedactor.redact("nothing here")).toBe("nothing here");
  });
});

describe("inventory scrubber shares the shapes", () => {
  for (const [name, secret] of SAMPLES) {
    it("scrubs " + name, () => {
      expect(scrubString("v " + secret)).not.toContain(secret.slice(-12));
    });
  }
  it("keeps sha256 digests", () => {
    expect(scrubString("sha256:" + HEX64)).toBe("sha256:" + HEX64);
  });
});

describe("persisted connector profiles are redacted on write", () => {
  it("never writes a credential, keeps the structure", () => {
    const written: Record<string, string> = {};
    const store = new ProfileStore("/p", {
      readFile: () => null,
      writeFile: (p: string, c: string) => void (written[p] = c),
      mkdirp: () => undefined,
    } as never);
    const key = "sk-" + "ant-api03-" + A;
    store.save({ schema: 1, key: "demo", command: "demo --api-key " + key, hash: HEX64 } as never);
    const text = Object.values(written)[0]!;
    expect(text).not.toContain(key);
    const parsed = JSON.parse(text) as { key: string; hash: string };
    expect(parsed.key).toBe("demo");
    expect(parsed.hash).toBe(HEX64);
    void fs;
    void os;
    void path;
  });
});
