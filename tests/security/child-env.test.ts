/**
 * S4 — child `Bash` processes must never inherit Harness Studio's vaulted
 * provider secrets (or any other credential-shaped variable).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createBuiltinTools,
  isCredentialEnvName,
  sanitizeChildEnv,
  strippedEnvNames,
  type BuiltinTool,
  type ToolContext,
  resolveShell,
  resolveShell,
} from "@harness-studio/harness";
import { Vault } from "@harness-studio/server";
import { repoRoot, tempRoot } from "./_helpers.js";

const SECRET = "sk-ant-api03-child-env-secret-0123456789";
const PASSPHRASE = "vault-passphrase-should-never-leak";
const GH_TOKEN = "ghp_" + "a".repeat(36);
const SAFE_VALUE = "visible-to-children";

const TOUCHED = ["ANTHROPIC_API_KEY", "HARNESS_VAULT_PASSPHRASE", "GITHUB_TOKEN", "SEC_TEST_SAFE"];
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

let bashTool: BuiltinTool;

beforeAll(() => {
  setEnv("ANTHROPIC_API_KEY", SECRET);
  setEnv("HARNESS_VAULT_PASSPHRASE", PASSPHRASE);
  setEnv("GITHUB_TOKEN", GH_TOKEN);
  setEnv("SEC_TEST_SAFE", SAFE_VALUE);
  bashTool = createBuiltinTools().find((tool) => tool.name === "Bash") as BuiltinTool;
  expect(bashTool).toBeDefined();
});

afterAll(() => {
  for (const name of TOUCHED) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function ctxFor(extra: Record<string, unknown> = {}): ToolContext {
  return {
    workspaceRoot: tempRoot("harness-env-ws-"),
    readFiles: new Map(),
    signal: new AbortController().signal,
    extra,
  };
}

async function run(command: string, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await bashTool.execute({ command, timeout: 15_000 }, ctxFor(extra));
  expect(result.isError).toBe(false);
  return result.text;
}

describe("S4 child environment", () => {
  it("classifies credential-shaped names but keeps socket paths", () => {
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "GITHUB_TOKEN",
      "NPM_TOKEN",
      "DATABASE_PASSWORD",
      "HARNESS_VAULT_PASSPHRASE",
      "SERVICE_PRIVATE_KEY",
      "MY_CREDENTIALS",
      "HARNESS_DATA_DIR",
    ]) {
      expect(isCredentialEnvName(name), name).toBe(true);
    }
    for (const name of ["SSH_AUTH_SOCK", "PATH", "HOME", "NODE_OPTIONS", "TERM"]) {
      expect(isCredentialEnvName(name), name).toBe(false);
    }

    const env = { PATH: "/bin", ANTHROPIC_API_KEY: SECRET, SSH_AUTH_SOCK: "/tmp/agent", HARNESS_X: "1" };
    expect(strippedEnvNames(env).sort()).toEqual(["ANTHROPIC_API_KEY", "HARNESS_X"]);
    expect(sanitizeChildEnv({ env })).toEqual({ PATH: "/bin", SSH_AUTH_SOCK: "/tmp/agent" });
  });

  it("strips provider keys, vault passphrases and tokens from a real shell", async () => {
    const command =
      resolveShell().kind === "cmd"
        ? 'echo key=%ANTHROPIC_API_KEY%& echo pass=%HARNESS_VAULT_PASSPHRASE%& echo gh=%GITHUB_TOKEN%& echo safe=%SEC_TEST_SAFE%'
        : 'echo "key=$ANTHROPIC_API_KEY"; echo "pass=$HARNESS_VAULT_PASSPHRASE"; echo "gh=$GITHUB_TOKEN"; echo "safe=$SEC_TEST_SAFE"';

    const output = await run(command);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(PASSPHRASE);
    expect(output).not.toContain(GH_TOKEN);
    // The child still gets a usable, ordinary environment.
    expect(output).toContain(SAFE_VALUE);
  });

  it("honours an explicit envWhitelist escape hatch", async () => {
    const command =
      resolveShell().kind === "cmd" ? "echo key=%ANTHROPIC_API_KEY%" : 'echo "key=$ANTHROPIC_API_KEY"';
    const output = await run(command, { envWhitelist: ["ANTHROPIC_API_KEY"] });
    expect(output).toContain(SECRET);
  });

  it("Vault.sanitizeEnv delegates to the same sanitizer", () => {
    const vault = new Vault({
      dataDir: path.join(tempRoot("harness-env-vault-"), "data"),
      keyring: null,
      fileStore: null,
    });
    const cleaned = vault.sanitizeEnv({
      PATH: "/bin",
      HARNESS_VAULT_PASSPHRASE: PASSPHRASE,
      ANTHROPIC_API_KEY: SECRET,
    });
    expect(cleaned).toEqual({ PATH: "/bin" });
    expect(vault.sanitizeEnv({ ANTHROPIC_API_KEY: SECRET }, ["ANTHROPIC_API_KEY"])).toEqual({
      ANTHROPIC_API_KEY: SECRET,
    });
  });

  it("keeps the MCP stdio spawn from inheriting the parent environment", () => {
    // StdioClientTransport only receives the config `env` map; the harness never
    // spreads process.env into it. Verified structurally to catch a regression
    // that adds `env: { ...process.env, ...cfg.env }`.
    const source = fs.readFileSync(path.join(repoRoot, "packages", "harness", "src", "mcp", "manager.ts"), "utf-8");
    expect(source).not.toMatch(/\.\.\.process\.env/);
  });
});
