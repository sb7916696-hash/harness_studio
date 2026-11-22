/**
 * S2 — Key Vault: real OS credential store (Windows Credential Manager via
 * @napi-rs/keyring) plus the AES-256-GCM encrypted-file fallback.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Vault } from "@harness-studio/server";
import { tempRoot } from "./_helpers.js";

const SECRET = "sk-ant-api03-" + crypto.randomBytes(24).toString("hex");
const NEW_SECRET = "sk-ant-api03-" + crypto.randomBytes(24).toString("hex");

describe("S2 vault", () => {
  it("round-trips a secret through the real OS keyring without exposing it", async () => {
    const root = tempRoot("harness-vault-keyring-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const keyId = "test:security:" + crypto.randomUUID();
    // A real KeyringStore (default) with the file backend disabled, so this
    // proves the OS credential store itself works on this host.
    const vault = new Vault({ dataDir, fileStore: null });
    try {
      const write = await vault.write(keyId, SECRET);
      expect(write.keyId).toBe(keyId);
      expect(write.storageBackend).toBe("os-keyring");
      expect(write.hint).not.toContain(SECRET);
      expect(write.hint.length).toBeLessThan(SECRET.length);

      expect(await vault.read(keyId)).toBe(SECRET);
      expect(await vault.backendFor(keyId)).toBe("os-keyring");

      const listed = await vault.list();
      const entry = listed.find((item) => item.keyId === keyId);
      expect(entry).toBeDefined();
      expect(JSON.stringify(listed)).not.toContain(SECRET);

      // Overwrite keeps exactly one entry and returns the new value.
      const second = await vault.write(keyId, NEW_SECRET);
      expect(second.storageBackend).toBe("os-keyring");
      expect(await vault.read(keyId)).toBe(NEW_SECRET);

      expect(await vault.delete(keyId)).toBe(true);
      expect(await vault.read(keyId)).toBeNull();
    } finally {
      await vault.delete(keyId).catch(() => false);
    }
  }, 60_000);

  it("encrypts the file fallback with AES-256-GCM and never stores plaintext", async () => {
    const root = tempRoot("harness-vault-file-");
    const dataDir = path.join(root, "data");
    const filePath = path.join(dataDir, "vault.enc");
    fs.mkdirSync(dataDir, { recursive: true });
    const passphrase = "correct horse battery staple " + crypto.randomUUID();

    const lockedKeyring = new Vault({ dataDir, passphrase, keyring: null, filePath });
    const write = await lockedKeyring.write("provider:anthropic", SECRET);
    expect(write.storageBackend).toBe("encrypted-file");
    expect(write.hint).not.toContain(SECRET);

    const blob = fs.readFileSync(filePath);
    expect(blob.subarray(0, 6).toString("ascii")).toBe("HSVLT1");
    expect(blob.length).toBeGreaterThan(6 + 32 + 12 + 16);
    expect(blob.includes(Buffer.from(SECRET, "utf-8"))).toBe(false);
    expect(blob.includes(Buffer.from("provider:anthropic", "utf-8"))).toBe(false);

    // A fresh instance with the same passphrase decrypts; a wrong one does not.
    const reopened = new Vault({ dataDir, passphrase, keyring: null, filePath });
    expect(await reopened.read("provider:anthropic")).toBe(SECRET);

    const wrong = new Vault({
      dataDir,
      passphrase: "wrong " + crypto.randomUUID(),
      keyring: null,
      filePath,
    });
    expect(await wrong.read("provider:anthropic")).toBeNull();

    // Overwriting rotates the IV: identical plaintext must not reuse ciphertext.
    const firstBlob = fs.readFileSync(filePath);
    await reopened.write("provider:anthropic", SECRET);
    const secondBlob = fs.readFileSync(filePath);
    expect(secondBlob.equals(firstBlob)).toBe(false);

    expect(await reopened.delete("provider:anthropic")).toBe(true);
    expect(await reopened.read("provider:anthropic")).toBeNull();
  }, 60_000);

  it("reports encrypted-file as locked when no passphrase is configured", async () => {
    const root = tempRoot("harness-vault-locked-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const vault = new Vault({ dataDir, keyring: null });
    const status = await vault.status();
    expect(status.keyring).toBe(false);
    expect(status.fileLocked).toBe(true);
    await expect(vault.write("provider:openai", SECRET)).rejects.toThrow(/No secret backend available/);
  });
});
