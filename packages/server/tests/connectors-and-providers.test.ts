/**
 * Adding a provider or a connector for the user, and signing in to a remote MCP
 * server: against a stand-in OAuth service and MCP server on this machine.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { buildApp, type BuiltApp } from "../src/app.js";
import { isSafeProviderUrl } from "../src/routes/providers.js";
import { MemorySecretStore, Vault } from "../src/vault/vault.js";

interface Fixture extends BuiltApp {
  home: string;
  workspace: string;
}

const open: Array<{ close(): Promise<unknown> | void }> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function start(): Fixture {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vel-conn-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "vel-conn-ws-"));
  dirs.push(home, workspace);
  const built = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: 4747,
    version: "test",
    userHome: home,
    dataDir: home,
    dbPath: path.join(home, "h.db"),
    vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }),
    catalog: [],
    log: () => undefined,
  });
  open.push(built.app);
  return { ...built, home, workspace };
}

/** A remote MCP server that wants a bearer token, with its own OAuth service. */
async function standIn(options: { dcr?: boolean } = {}): Promise<{ url: string; state: { registered: number; verifierOk: boolean; tokensIssued: number; authHeaders: string[] } }> {
  const state = { registered: 0, verifierOk: false, tokensIssued: 0, authHeaders: [] as string[] };
  let challenge = "";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json(200, { resource: base + "/mcp", authorization_servers: [base] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: base,
          authorization_endpoint: base + "/authorize",
          token_endpoint: base + "/token",
          ...(options.dcr === false ? {} : { registration_endpoint: base + "/register" }),
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register") {
        state.registered++;
        return json(201, { ...JSON.parse(raw), client_id: "client-1" });
      }
      if (url.pathname === "/authorize") {
        challenge = url.searchParams.get("code_challenge") ?? "";
        return json(200, {});
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(raw);
        const expected = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        state.verifierOk = expected === challenge && form.get("code") === "good-code";
        if (!state.verifierOk) return json(400, { error: "invalid_grant" });
        state.tokensIssued++;
        return json(200, { access_token: "access-token-1", token_type: "bearer", refresh_token: "refresh-1", expires_in: 3600 });
      }
      if (url.pathname === "/mcp") {
        state.authHeaders.push(req.headers.authorization ?? "");
        if (req.headers.authorization !== "Bearer access-token-1") {
          return json(401, {}, { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' });
        }
        const message = raw === "" ? null : (JSON.parse(raw) as { id?: number; method?: string });
        if (message === null || message.id === undefined) {
          res.writeHead(202);
          return res.end();
        }
        if (message.method === "initialize") {
          return json(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } } });
        }
        if (message.method === "tools/list") {
          return json(200, { jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "ping", description: "d", inputSchema: { type: "object" } }] } });
        }
        return json(200, { jsonrpc: "2.0", id: message.id, result: {} });
      }
      return json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({ close: () => new Promise((resolve) => server.close(resolve)) });
  return { url: "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp", state };
}

describe("signing in to a connector", () => {
  it("goes from needing sign-in to connected, and keeps tokens out of settings files", async () => {
    const service = await standIn();
    const fx = start();
    const added = await fx.app.inject({ method: "POST", url: "/api/connectors", payload: { name: "stand-in", url: service.url } });
    expect(added.statusCode).toBe(201);
    const view = added.json<{ status: string; authUrl?: string }>();
    expect(view.status).toBe("needs_auth");
    expect(service.state.registered).toBe(1);

    const authUrl = new URL(view.authUrl as string);
    expect(authUrl.pathname).toBe("/authorize");
    expect(authUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4747/api/mcp/oauth/callback");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state") as string;
    // The challenge is recorded the way the browser's visit would record it.
    await fetch(authUrl);

    const forged = await fx.app.inject({ method: "GET", url: "/api/mcp/oauth/callback?code=good-code&state=forged" });
    expect(forged.statusCode).toBe(400);
    expect(service.state.tokensIssued).toBe(0);

    const done = await fx.app.inject({ method: "GET", url: "/api/mcp/oauth/callback?code=good-code&state=" + encodeURIComponent(state) });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain("Connected");
    expect(service.state.verifierOk).toBe(true);

    const servers = (await fx.app.inject({ method: "GET", url: "/api/mcp" })).json<{ servers: Array<{ name: string; status: string; tools: unknown[] }> }>().servers;
    const server = servers.find((s) => s.name === "stand-in");
    expect(server?.status).toBe("connected");
    expect(server?.tools.length).toBe(1);
    expect(service.state.authHeaders.at(-1)).toBe("Bearer access-token-1");

    const settings = fs.readFileSync(path.join(fx.home, ".harness", "settings.json"), "utf-8");
    expect(settings).not.toContain("access-token-1");
    expect(settings).not.toContain("refresh-1");
    expect(await fx.ctx.vault.read("mcp:oauth:stand-in")).toContain("access-token-1");

    // Reloading reuses the saved token without asking again.
    fx.ctx.mcp.load();
    await fx.ctx.mcp.connectAll();
    expect(fx.ctx.mcp.list().find((s) => s.name === "stand-in")?.status).toBe("connected");
    expect(service.state.registered).toBe(1);

    await fx.app.inject({ method: "POST", url: "/api/mcp/stand-in/sign-out" });
    expect(await fx.ctx.vault.read("mcp:oauth:stand-in")).not.toContain("access-token-1");
    expect(fx.ctx.mcp.list().find((s) => s.name === "stand-in")?.status).toBe("needs_auth");

    await fx.app.inject({ method: "DELETE", url: "/api/mcp/stand-in" });
    expect(fx.ctx.mcp.list().some((s) => s.name === "stand-in")).toBe(false);
    expect(await fx.ctx.vault.read("mcp:oauth:stand-in")).toBeNull();
  });

  it("reports a cancelled sign-in, escaping what the URL says", async () => {
    const fx = start();
    const res = await fx.app.inject({ method: "GET", url: "/api/mcp/oauth/callback?error=access_denied&error_description=" + encodeURIComponent("<script>alert(1)</script>") });
    expect(res.body).toContain("Sign-in cancelled");
    expect(res.body).not.toContain("<script>");
  });

  it("explains a service that can't do automatic sign-in, and accepts a token", async () => {
    const service = await standIn({ dcr: false });
    const fx = start();
    const added = (await fx.app.inject({ method: "POST", url: "/api/connectors", payload: { name: "no-dcr", url: service.url } })).json<{ status: string; error?: string }>();
    expect(added.status).toBe("error");
    expect(added.error).toContain("access token");

    const withToken = await fx.app.inject({ method: "POST", url: "/api/connectors", payload: { name: "no-dcr", url: service.url, token: "access-token-1" } });
    expect(withToken.json<{ status: string }>().status).toBe("connected");
    const settings = fs.readFileSync(path.join(fx.home, ".harness", "settings.json"), "utf-8");
    expect(settings).not.toContain("access-token-1");
    expect(settings).toContain("${secret:mcp-token-no-dcr}");

    await fx.app.inject({ method: "DELETE", url: "/api/mcp/no-dcr" });
    expect(await fx.ctx.vault.read("mcp-token-no-dcr")).toBeNull();
  });

  it("lists the directory, marking what is already added", async () => {
    const service = await standIn();
    const fx = start();
    await fx.app.inject({ method: "POST", url: "/api/connectors", payload: { name: "github", url: service.url } });
    const { connectors } = (await fx.app.inject({ method: "GET", url: "/api/connectors" })).json<{ connectors: Array<{ id: string; added: boolean }> }>();
    expect(connectors.length).toBeGreaterThan(20);
    expect(connectors.find((c) => c.id === "github")?.added).toBe(true);
    expect(connectors.find((c) => c.id === "linear")?.added).toBe(false);
  });
});

describe("tokens for local MCP servers", () => {
  it("keeps them in the vault, and lets a waiting server be given one", async () => {
    const fx = start();
    const added = await fx.app.inject({
      method: "POST",
      url: "/api/mcp",
      payload: { name: "local", type: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"], secretEnv: { MY_TOKEN: "plain-secret-value" } },
    });
    expect(added.statusCode).toBe(201);
    const saved_ = fs.readFileSync(fx.ctx.settings.userPath(), "utf-8");
    expect(saved_).not.toContain("plain-secret-value");
    expect(saved_).toContain("${secret:mcp-env-local-MY_TOKEN}");
    expect(await fx.ctx.vault.read("mcp-env-local-MY_TOKEN")).toBe("plain-secret-value");

    const saved = await fx.app.inject({ method: "PUT", url: "/api/mcp/secrets/github-token", payload: { value: "t1" } });
    expect(saved.statusCode).toBe(200);
    expect(await fx.ctx.vault.read("github-token")).toBe("t1");
    const provider = await fx.app.inject({ method: "PUT", url: "/api/mcp/secrets/" + encodeURIComponent("provider:openai"), payload: { value: "stolen" } });
    expect(provider.statusCode).toBe(400);
    expect(await fx.ctx.vault.read("provider:openai")).toBeNull();
  });
});

describe("adding a provider", () => {
  it("adds one for the user in any folder, lists its models, and removes it with its key", async () => {
    const seen: string[] = [];
    const gateway = http.createServer((req, res) => {
      seen.push(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }));
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    open.push({ close: () => new Promise((resolve) => gateway.close(resolve)) });
    const baseUrl = "http://127.0.0.1:" + (gateway.address() as { port: number }).port + "/v1";

    const fx = start();
    const added = await fx.app.inject({ method: "POST", url: "/api/providers", payload: { id: "my-gateway", displayName: "My Gateway", baseUrl } });
    expect(added.statusCode).toBe(201);
    await fx.ctx.vault.write("provider:my-gateway", "my-key");

    const list = (await fx.app.inject({ method: "GET", url: "/api/providers" })).json<{ providers: Array<{ id: string; status: string; models: Array<{ id: string }> }> }>().providers;
    const row = list.find((p) => p.id === "my-gateway");
    expect(row?.status).toBe("connected");
    expect(row?.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(seen.at(-1)).toBe("Bearer my-key");

    const test = await fx.app.inject({ method: "POST", url: "/api/providers/my-gateway/test", payload: {} });
    expect(test.json<{ ok: boolean }>().ok).toBe(true);

    const removed = await fx.app.inject({ method: "DELETE", url: "/api/providers/my-gateway" });
    expect(removed.statusCode).toBe(200);
    expect(await fx.ctx.vault.read("provider:my-gateway")).toBeNull();
    const after = (await fx.app.inject({ method: "GET", url: "/api/providers" })).json<{ providers: Array<{ id: string }> }>().providers;
    expect(after.some((p) => p.id === "my-gateway")).toBe(false);
  });

  it("offers the model names given for a service with no list", async () => {
    const fx = start();
    await fx.app.inject({ method: "POST", url: "/api/providers", payload: { id: "no-list", displayName: "No List", baseUrl: "http://127.0.0.1:9/v1", modelIds: ["only-model"] } });
    const list = (await fx.app.inject({ method: "GET", url: "/api/providers" })).json<{ providers: Array<{ id: string; models: Array<{ id: string }> }> }>().providers;
    expect(list.find((p) => p.id === "no-list")?.models.map((m) => m.id)).toEqual(["only-model"]);
  });

  it("refuses to send a key unencrypted across the internet, or to replace a built-in", async () => {
    expect(isSafeProviderUrl("https://api.example.com/v1")).toBe(true);
    expect(isSafeProviderUrl("http://127.0.0.1:1234/v1")).toBe(true);
    expect(isSafeProviderUrl("http://192.168.1.20:8000/v1")).toBe(true);
    expect(isSafeProviderUrl("http://api.example.com/v1")).toBe(false);
    expect(isSafeProviderUrl("http://10.example.com/v1")).toBe(false);
    expect(isSafeProviderUrl("http://127.0.0.1.example.com/v1")).toBe(false);
    expect(isSafeProviderUrl("http://192.168.1.1.nip.io/v1")).toBe(false);
    expect(isSafeProviderUrl("http://printer.local/v1")).toBe(true);
    expect(isSafeProviderUrl("ftp://example.com")).toBe(false);

    const fx = start();
    const plain = await fx.app.inject({ method: "POST", url: "/api/providers", payload: { id: "plain", displayName: "Plain", baseUrl: "http://api.example.com/v1" } });
    expect(plain.statusCode).toBe(400);
    const builtin = await fx.app.inject({ method: "POST", url: "/api/providers", payload: { id: "openai", displayName: "Fake", baseUrl: "https://evil.example.com/v1" } });
    expect(builtin.statusCode).toBe(409);
  });

  it("lists the directory, filling in which address parts are the user's", async () => {
    const fx = start();
    const { providers } = (await fx.app.inject({ method: "GET", url: "/api/providers/directory" })).json<{ providers: Array<{ id: string; placeholders: string[]; local?: boolean }> }>();
    expect(providers.length).toBeGreaterThan(50);
    expect(providers.find((p) => p.id === "azure-openai")?.placeholders).toEqual(["RESOURCE"]);
    expect(providers.find((p) => p.id === "mistral")?.placeholders).toEqual([]);
    expect(providers.find((p) => p.id === "lmstudio")?.local).toBe(true);
  });
});
