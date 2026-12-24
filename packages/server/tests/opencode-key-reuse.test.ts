/**
 * The OpenCode provider reuses the key the user already stored for OpenCode, under whichever id it
 * was saved with. A key must never be needed twice, and the alias must not let one provider read
 * another's secret.
 */
import { describe, expect, it } from "vitest";
import { MemorySecretStore, Vault, hasProviderKey, providerKeyIds } from "../src/vault/vault.js";

const KEY = "sk-opencode-0123456789abcdefghij";

describe("OpenCode key reuse", () => {
  it("lists both ids a provider may be stored under, newest first", () => {
    expect(providerKeyIds("provider:opencode")).toEqual(["provider:opencode", "provider:opencode-zen"]);
  });

  it("leaves other providers with a single id", () => {
    expect(providerKeyIds("provider:anthropic")).toEqual(["provider:anthropic"]);
  });

  it("finds a key stored under the old OpenCode id", () => {
    expect(hasProviderKey(["provider:opencode-zen"], "provider:opencode")).toBe(true);
    expect(hasProviderKey(["provider:opencode"], "provider:opencode")).toBe(true);
  });

  it("does not treat another provider's key as OpenCode's", () => {
    expect(hasProviderKey(["provider:anthropic"], "provider:opencode")).toBe(false);
  });

  it("reads through to a key saved under the previous id", async () => {
    const store = new MemorySecretStore("file");
    await store.write("provider:opencode-zen", KEY);
    const vault = new Vault({ dataDir: "", keyring: store, disableKeyring: false } as never);
    expect(await vault.read("provider:opencode")).toBe(KEY);
  });
});
