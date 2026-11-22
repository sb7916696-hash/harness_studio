/**
 * S10 — MCP configs may only reference vaulted secrets (`${secret:KEY}`); a
 * plaintext credential is refused at parse time and by the HTTP API.
 */
import { describe, expect, it } from "vitest";
import { parseMcpServers, resolveSecretRefs } from "@harness-studio/harness";
import { postJson, startSecurityServer } from "./_helpers.js";

const ANTHROPIC_KEY = "sk-ant-api03-" + "a".repeat(44);
const GITHUB_KEY = "ghp_" + "b".repeat(36);
const JWT =
  "eyJhbGciOiJIUzI1NiJ9." + "c".repeat(24) + "." + "d".repeat(24);

describe("S10 MCP secrets", () => {
  it("accepts vault references for env, headers and args", () => {
    const parsed = parseMcpServers({
      files: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "${secret:workspace-token}"],
        env: { FILES_TOKEN: "${secret:mcp-token}", PLAIN_SETTING: "debug" },
      },
      remote: {
        type: "streamable-http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer ${secret:remote-token}", "X-Trace": "on" },
      },
    });
    expect(Object.keys(parsed).sort()).toEqual(["files", "remote"]);
    expect(JSON.stringify(parsed)).toContain("${secret:mcp-token}");
  });

  it("refuses token-shaped values even under an innocuous name", () => {
    for (const value of [ANTHROPIC_KEY, GITHUB_KEY, JWT]) {
      expect(() =>
        parseMcpServers({
          probe: { type: "stdio", command: "node", env: { HARMLESS: value } },
        }),
      ).toThrow(/plaintext secrets are not allowed/);
    }
  });

  it("refuses plaintext values under credential-shaped names", () => {
    for (const name of ["API_KEY", "GITHUB_TOKEN", "DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "MY_CREDENTIALS"]) {
      expect(() =>
        parseMcpServers({
          probe: { type: "stdio", command: "node", env: { [name]: "hunter2-but-longer" } },
        }),
      ).toThrow(/plaintext secrets/);
    }
  });

  it("refuses credential headers and token-shaped args", () => {
    expect(() =>
      parseMcpServers({
        remote: {
          type: "sse",
          url: "https://mcp.example.com/sse",
          headers: { authorization: "Basic abcdefghijklmnop" },
        },
      }),
    ).toThrow(/headers\.authorization/);

    expect(() =>
      parseMcpServers({
        remote: {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp",
          headers: { Cookie: "session=plaintext-value" },
        },
      }),
    ).toThrow(/headers\.Cookie/i);

    expect(() =>
      parseMcpServers({
        probe: { type: "stdio", command: "node", args: ["--token", GITHUB_KEY] },
      }),
    ).toThrow(/args\[1\]/);
  });

  it("names every offending field in one error", () => {
    let message = "";
    try {
      parseMcpServers({
        a: { type: "stdio", command: "node", env: { API_KEY: "one-two-three-four" } },
        b: {
          type: "streamable-http",
          url: "https://x.example",
          headers: { Authorization: "Bearer " + GITHUB_KEY },
        },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("mcpServers.a.env.API_KEY");
    expect(message).toContain("mcpServers.b.headers.Authorization");
    expect(message).toContain("${secret:KEY}");
  });

  it("keeps ordinary non-secret config untouched", () => {
    const parsed = parseMcpServers({
      files: {
        type: "stdio",
        command: "npx",
        args: ["-y", "server-filesystem", "/tmp/ws"],
        env: { LOG_LEVEL: "debug", NODE_ENV: "development" },
        timeoutMs: 15_000,
        disabled: false,
      },
    });
    expect(parsed.files).toMatchObject({ type: "stdio", command: "npx", timeoutMs: 15_000 });
  });

  it("resolves refs from the vault at connect time and rejects missing keys", async () => {
    const config = {
      headers: { Authorization: "Bearer ${secret:remote-token}" },
      env: { A: "${secret:a}", B: "plain ${secret:b} tail" },
    };
    const resolved = await resolveSecretRefs(config, async (key) =>
      key === "remote-token" ? "resolved-secret" : key === "a" ? "va" : "vb",
    );
    expect(resolved.headers.Authorization).toBe("Bearer resolved-secret");
    expect(resolved.env).toEqual({ A: "va", B: "plain vb tail" });

    await expect(
      resolveSecretRefs({ env: { A: "${secret:absent}" } }, async () => null),
    ).rejects.toThrow(/MCP secret not available in vault: absent/);
  });

  it("returns 400 from POST /api/mcp for a plaintext secret", async () => {
    const server = await startSecurityServer();
    try {
      const rejected = await postJson(server, "/api/mcp", {
        name: "leaky",
        type: "stdio",
        command: "node",
        env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      });
      expect(rejected.status).toBe(400);
      expect(rejected.text).toContain("plaintext secrets");
      expect(rejected.text).not.toContain(ANTHROPIC_KEY);

      const badRef = await postJson(server, "/api/mcp", {
        name: "leaky2",
        type: "streamable-http",
        url: "https://mcp.example.com",
        headers: { Authorization: "Bearer " + GITHUB_KEY },
      });
      expect(badRef.status).toBe(400);
      expect(badRef.text).not.toContain(GITHUB_KEY);
    } finally {
      await server.close();
    }
  });
});
