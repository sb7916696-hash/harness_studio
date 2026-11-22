/**
 * Phase 6 vault suite (spec 15): masked hints, redaction, encrypted-file
 * fallback, and the "no backend" failure mode that must surface as a structured
 * 503 rather than a crash.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MemorySecretStore, Vault, VaultUnavailableError } from "../src/vault/vault.js";
import { EncryptedFileStore } from "../src/vault/encrypted-file.js";
import { Redactor, globalRedactor, secretFingerprint } from "../src/vault/redactor.js";
import { buildApp } from "../src/app.js";
import { freshDir, makeWorkspace } from "./helpers.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* best-effort */
    }
  }
});

function tempDir(): string {
  const dir = freshDir();
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("MemorySecretStore", () => {
  it("stores, lists and deletes without exposing raw values", async () => {
    const store = new MemorySecretStore("os-keyring");
    const secret = "sk-ant-api03-0123456789abcdefghij";
    const written = await store.write("provider:anthropic", secret);
    expect(written.hint).toBe("sk-a...ghij");
    expect(written.hint).not.toContain("0123456789");

    const entries = await store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.storageBackend).toBe("os-keyring");

    expect(await store.read("provider:anthropic")).toBe(secret);
    expect(await store.delete("provider:anthropic")).toBe(true);
    expect(await store.delete("provider:anthropic")).toBe(false);
    expect(await store.read("provider:anthropic")).toBeNull();
  });
});

describe("Vault", () => {
  it("writes through the keyring and reports its status", async () => {
    const vault = new Vault({
      dataDir: tempDir(),
      keyring: new MemorySecretStore("os-keyring"),
      fileStore: null,
    });
    const result = await vault.write("provider:openai", "sk-proj-1234567890abcdef");
    expect(result.storageBackend).toBe("os-keyring");

    const status = await vault.status();
    expect(status.keyring).toBe(true);
    expect(status.encryptedFile).toBe(false);

    expect(await vault.read("provider:openai")).toBe("sk-proj-1234567890abcdef");
  });

  it("raises VAULT_UNAVAILABLE when no backend can persist", async () => {
    const vault = new Vault({ dataDir: tempDir(), keyring: null, fileStore: null });
    expect(await vault.read("provider:openai")).toBeNull();
    await expect(vault.write("provider:openai", "secret-value")).rejects.toBeInstanceOf(VaultUnavailableError);
    const status = await vault.status();
    expect(status.keyring).toBe(false);
    expect(status.fileLocked).toBe(true);
  });

  it("round-trips the encrypted-file fallback and rejects a wrong passphrase", async () => {
    const dir = tempDir();
    const file = path.join(dir, "vault.enc");
    const store = new EncryptedFileStore(file, "correct horse battery staple");
    await store.write("mcp:demo", "super-secret-token-value");

    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).not.toContain("super-secret-token-value");

    const reopened = new EncryptedFileStore(file, "correct horse battery staple");
    expect(await reopened.read("mcp:demo")).toBe("super-secret-token-value");
    expect((await reopened.list())[0]?.hint).toBe("supe...alue");

    const wrong = new EncryptedFileStore(file, "wrong passphrase");
    await expect(wrong.read("mcp:demo")).rejects.toThrow(/authentication failed|wrong passphrase/i);
  });

  it("refuses to touch an encrypted file without a passphrase", async () => {
    const dir = tempDir();
    const file = path.join(dir, "vault.enc");
    await new EncryptedFileStore(file, "passphrase").write("mcp:x", "value-12345678");

    const locked = new EncryptedFileStore(file);
    expect(await locked.available()).toBe(false);
    await expect(locked.read("mcp:x")).rejects.toThrow(/locked/i);
  });

  it("surfaces an unavailable vault as a 503 through the API", async () => {
    const dir = tempDir();
    const workspace = makeWorkspace(dir);
    const { app } = buildApp({
      workspaceRoot: workspace,
      host: "127.0.0.1",
      port: 0,
      version: "test",
      vault: new Vault({ dataDir: dir, keyring: null, fileStore: null }),
      dbPath: ":memory:",
      heartbeatMs: 0,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/vault/keys",
        payload: { keyId: "provider:openai", secret: "sk-proj-1234567890abcdef" },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: "vault.unavailable" } });

      const health = await app.inject({ method: "GET", url: "/api/health" });
      expect((health.json() as { keyringBackend: string }).keyringBackend).toBe("unavailable");
    } finally {
      await app.close();
    }
  });
});

describe("Redactor", () => {
  it("scrubs registered values, token shapes and nested payloads", () => {
    const redactor = new Redactor();
    redactor.addSecret("my-literal-secret-value");

    expect(redactor.redact("token=my-literal-secret-value end")).toBe("token=[REDACTED] end");
    expect(redactor.redact("Authorization: Bearer abcdefghijklmnopqrst")).toContain("[REDACTED]");
    expect(redactor.redact("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toBe("key [REDACTED]");

    const scrubbed = redactor.redactObject({
      nested: { deep: ["sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"] },
      count: 3,
      ok: true,
    });
    expect(JSON.stringify(scrubbed)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(scrubbed.count).toBe(3);
    expect(scrubbed.ok).toBe(true);
  });

  it("removes secrets on vault delete and fingerprints deterministically", () => {
    const redactor = new Redactor();
    redactor.addSecret("secret-value-123");
    expect(redactor.redact("secret-value-123")).toBe("[REDACTED]");
    redactor.removeSecret("secret-value-123");
    expect(redactor.redact("secret-value-123")).toBe("secret-value-123");

    expect(secretFingerprint("abc")).toBe(secretFingerprint("abc"));
    expect(secretFingerprint("abc")).not.toBe(secretFingerprint("abd"));
    expect(secretFingerprint("abc")).not.toContain("abc");
  });

  it("is the same instance the hub and vault share", () => {
    globalRedactor.addSecret("shared-secret-value");
    expect(globalRedactor.redact("shared-secret-value")).toBe("[REDACTED]");
  });
});
