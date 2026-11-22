/**
 * The global folder: what the user sets up has to be there in every folder they open.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyInstallSkills, ensureGlobalHome, summarizeWorkspaceConfig, WorkspaceTrustStore } from "@harness-studio/harness";
import { freshDir, makeTestApp, makeWorkspace, type TestApp } from "./helpers.js";

const open: TestApp[] = [];
let gateway: http.Server | null = null;

afterEach(async () => {
  for (const item of open.splice(0)) await item.app.close();
  gateway?.close();
  gateway = null;
});

/** An OpenAI-compatible service whose list depends on the key, as a real one's does. */
async function fakeGateway(): Promise<string> {
  gateway = http.createServer((req, res) => {
    const key = (req.headers.authorization ?? "").replace("Bearer ", "");
    res.setHeader("content-type", "application/json");
    if (key === "") {
      res.statusCode = 401;
      res.end("{}");
      return;
    }
    res.end(JSON.stringify({ data: [{ id: "model-for-" + key }] }));
  });
  await new Promise<void>((resolve) => gateway?.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (gateway.address() as AddressInfo).port + "/v1";
}

interface Row {
  id: string;
  status: string;
  models: Array<{ id: string }>;
}

async function row(app: TestApp, id: string): Promise<Row | undefined> {
  const res = await app.app.inject({ method: "GET", url: "/api/providers" });
  return res.json<{ providers: Row[] }>().providers.find((p) => p.id === id);
}

const putKey = (app: TestApp, keyId: string, value: string) =>
  app.app.inject({ method: "POST", url: "/api/vault/keys", payload: { keyId, secret: value } });

describe("a provider the user added", () => {
  it("survives a folder switch, and a replaced key lists that key's models", async () => {
    const app = makeTestApp();
    open.push(app);
    const baseUrl = await fakeGateway();
    const added = await app.app.inject({ method: "POST", url: "/api/providers", payload: { id: "acme", displayName: "Acme", baseUrl } });
    expect(added.statusCode).toBe(201);
    expect((await putKey(app, "provider:acme", "first")).statusCode).toBeLessThan(300);
    expect((await row(app, "acme"))?.models.map((m) => m.id)).toEqual(["model-for-first"]);

    const elsewhere = makeWorkspace();
    expect((await app.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: elsewhere } })).statusCode).toBe(200);
    expect((await row(app, "acme"))?.models.map((m) => m.id)).toEqual(["model-for-first"]);

    await putKey(app, "provider:acme", "second");
    expect((await row(app, "acme"))?.models.map((m) => m.id)).toEqual(["model-for-second"]);
  });
});

describe("ensureGlobalHome", () => {
  function install(home: string, settings: Record<string, unknown>, trusted: boolean): string {
    const root = freshDir("vel-install-");
    fs.mkdirSync(path.join(root, ".harness", "skills", "one"), { recursive: true });
    fs.writeFileSync(path.join(root, ".harness", "settings.json"), JSON.stringify(settings));
    fs.writeFileSync(path.join(root, ".harness", "skills", "one", "SKILL.md"), "---\nname: one\n---\nbody\n");
    if (trusted) {
      const store = new WorkspaceTrustStore(home);
      store.grant(root, summarizeWorkspaceConfig(root).fingerprint as string);
    }
    return root;
  }
  const settingsOf = (home: string) => JSON.parse(fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8")) as Record<string, Record<string, unknown>>;
  const shipped = {
    customProviders: { google: { baseUrl: "https://g" }, groq: { baseUrl: "https://shipped" } },
    mcpServers: { memory: { type: "stdio", command: "npx" } },
  };

  it("creates every folder, without needing anything else first", () => {
    const home = freshDir("vel-home-");
    const { paths } = ensureGlobalHome({ home });
    for (const dir of [paths.skills, paths.agents, paths.commands, paths.plugins, paths.outputStyles, paths.projects, paths.data]) {
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    }
    expect(settingsOf(home)).toEqual({});
  });

  it("copies a trusted install's providers, MCP servers and skills once, and what the user set wins", async () => {
    const home = freshDir("vel-home-");
    fs.mkdirSync(path.join(home, ".harness"));
    fs.writeFileSync(path.join(home, ".harness", "settings.json"), JSON.stringify({ customProviders: { groq: { baseUrl: "https://mine" } } }));
    const installRoot = install(home, shipped, true);

    expect(ensureGlobalHome({ home, installRoot }).copiedSettings.sort()).toEqual(["google", "memory"]);
    expect(settingsOf(home).customProviders).toEqual({ groq: { baseUrl: "https://mine" }, google: { baseUrl: "https://g" } });
    expect(settingsOf(home).mcpServers).toEqual(shipped.mcpServers);
    expect(await copyInstallSkills({ home, installRoot })).toBe(true);
    expect(fs.existsSync(path.join(home, ".harness", "skills", "one", "SKILL.md"))).toBe(true);

    // Removed by the user afterwards, it must not come back on the next start.
    fs.writeFileSync(path.join(home, ".harness", "settings.json"), "{}");
    fs.rmSync(path.join(home, ".harness", "skills", "one"), { recursive: true });
    expect(ensureGlobalHome({ home, installRoot }).copiedSettings).toEqual([]);
    expect(await copyInstallSkills({ home, installRoot })).toBe(false);
    expect(settingsOf(home)).toEqual({});
    expect(fs.existsSync(path.join(home, ".harness", "skills", "one"))).toBe(false);
  });

  it("copies nothing from an install the user never trusted", async () => {
    const home = freshDir("vel-home-");
    const installRoot = install(home, shipped, false);
    expect(ensureGlobalHome({ home, installRoot }).copiedSettings).toEqual([]);
    expect(await copyInstallSkills({ home, installRoot })).toBe(false);
    expect(settingsOf(home)).toEqual({});
  });
});
