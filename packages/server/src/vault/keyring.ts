/**
 * OS credential-store backend (spec 15 §9.2): @napi-rs/keyring under service
 * "HarnessStudio", account keyId. Windows Credential Manager / macOS Keychain /
 * Linux Secret Service.
 *
 * Keyrings cannot enumerate entries, so a non-secret index (keyId + masked hint
 * + timestamp) is kept beside the vault for GET /api/vault/keys.
 */
import fs from "node:fs";
import path from "node:path";
import { AsyncEntry } from "@napi-rs/keyring";
import {
  maskHint,
  VaultUnavailableError,
  type SecretStore,
  type StorageBackend,
  type VaultEntry,
  type VaultWriteResult,
} from "./secret-store.js";
import { globalRedactor } from "./redactor.js";

export const KEYRING_SERVICE = "HarnessStudio";

interface IndexEntry {
  keyId: string;
  hint: string;
  updatedAt: number;
}

interface IndexDoc {
  version: 1;
  entries: Record<string, IndexEntry>;
}

export class KeyringStore implements SecretStore {
  readonly backend: StorageBackend = "os-keyring";
  private readonly indexPath: string;
  private index: IndexDoc | null = null;
  private readonly problems: string[] = [];

  constructor(indexPath: string) {
    this.indexPath = indexPath;
  }

  async available(): Promise<boolean> {
    return true;
  }

  /** Problems found with the key index (an unreadable file is kept aside, never deleted). Loads the index first. */
  notices(): string[] {
    this.loadIndex();
    return [...this.problems];
  }

  private loadIndex(): IndexDoc {
    if (this.index !== null) return this.index;
    this.index = { version: 1, entries: {} };
    if (!fs.existsSync(this.indexPath)) return this.index;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf-8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
      const entries = (parsed as { entries?: unknown }).entries;
      if (entries !== undefined && (typeof entries !== "object" || entries === null || Array.isArray(entries))) throw new Error("entries is not an object");
      this.index = { version: 1, entries: (entries ?? {}) as Record<string, IndexEntry> };
    } catch (e) {
      const aside = `${this.indexPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      let kept = "";
      try {
        fs.renameSync(this.indexPath, aside);
        kept = `; the file was kept as ${path.basename(aside)}`;
      } catch { /* the notice still says what happened */ }
      this.problems.push(`${path.basename(this.indexPath)} could not be read (${(e as Error).message}): the key list starts empty${kept}. Secrets in the OS key store are unaffected; re-save a key to list it again.`);
    }
    return this.index;
  }

  private saveIndex(): void {
    if (this.index === null) return;
    try {
      fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
      const tmp = `${this.indexPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.index, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.indexPath);
    } catch {
      /* listing degrades, secrets are unaffected */
    }
  }

  async write(keyId: string, secret: string): Promise<VaultWriteResult> {
    try {
      const entry = new AsyncEntry(KEYRING_SERVICE, keyId);
      await entry.setPassword(secret);
    } catch (e) {
      throw new VaultUnavailableError(`OS keyring write failed: ${(e as Error).message}`);
    }
    const index = this.loadIndex();
    index.entries[keyId] = { keyId, hint: maskHint(secret), updatedAt: Date.now() };
    this.saveIndex();
    globalRedactor.addSecret(secret);
    return { keyId, configured: true, hint: maskHint(secret), storageBackend: this.backend };
  }

  async read(keyId: string): Promise<string | null> {
    try {
      const entry = new AsyncEntry(KEYRING_SERVICE, keyId);
      const secret = await entry.getPassword();
      if (secret !== null && secret !== undefined) globalRedactor.addSecret(secret);
      return secret ?? null;
    } catch {
      return null;
    }
  }

  async delete(keyId: string): Promise<boolean> {
    let removed = false;
    try {
      const entry = new AsyncEntry(KEYRING_SERVICE, keyId);
      removed = await entry.deletePassword();
    } catch {
      removed = false;
    }
    const index = this.loadIndex();
    if (index.entries[keyId] !== undefined) {
      delete index.entries[keyId];
      this.saveIndex();
      removed = true;
    }
    return removed;
  }

  async list(): Promise<VaultEntry[]> {
    const index = this.loadIndex();
    return Object.values(index.entries)
      .map((e) => ({ ...e, storageBackend: this.backend }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
