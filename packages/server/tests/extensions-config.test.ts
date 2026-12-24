/**
 * The Extensions flyout's two server-side powers: switching one configured MCP
 * server off without deleting it, and revealing (creating when needed) the file
 * that holds a family's settings. No network, no file manager in tests.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { McpController } from "../src/mcp/controller.js";
import { freshDir, makeTestApp } from "./helpers.js";

function readSettings(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
}

describe("an MCP server can be switched off and back on", () => {
  const root = freshDir();
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const settings = path.join(home, ".harness", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    settings,
    JSON.stringify({ mcpServers: { demo: { type: "stdio", command: "node", args: ["-e", ""] } } }, null, 2) + "\n",
    "utf-8",
  );

  const controller = new McpController({
    workspaceRoot: workspace,
    trust: { isAllowed: () => false, editByUser: (_root, write) => write() },
    getSecret: async () => null,
    userHome: home,
  });
  // The switch itself is what this test covers; connecting is a separate concern.
  (controller as unknown as { connectAll: () => Promise<void> }).connectAll = async () => {};
  controller.load();

  it("keeps the entry, marks it disabled and reports the status", async () => {
    await controller.setEnabled("demo", false);
    const doc = readSettings(settings) as { mcpServers: Record<string, { disabled?: boolean }> };
    expect(doc.mcpServers.demo?.disabled).toBe(true);
    expect(controller.list().find((s) => s.name === "demo")?.status).toBe("disabled");
  });

  it("removes the mark when switched back on", async () => {
    await controller.setEnabled("demo", true);
    const doc = readSettings(settings) as { mcpServers: Record<string, { disabled?: boolean }> };
    expect(doc.mcpServers.demo?.disabled).toBeUndefined();
    expect(controller.list().find((s) => s.name === "demo")?.status).not.toBe("disabled");
  });

  it("refuses an unknown server", async () => {
    await expect(controller.setEnabled("missing", false)).rejects.toThrow(/Unknown MCP server/);
  });
});

describe("the configuration-file route", () => {
  const app = makeTestApp();
  afterAll(async () => {
    await app.app.close();
  });

  it("switches one configured server off without deleting it", async () => {
    const file = path.join(app.ctx.userHome, ".harness", "settings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { demo: { type: "stdio", command: "node", args: ["-e", ""] } } }, null, 2) + "\n", "utf-8");
    app.ctx.mcp.load();

    const res = await app.app.inject({ method: "PATCH", url: "/api/mcp/demo", payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { status: string }).status).toBe("disabled");
    const doc = readSettings(file) as { mcpServers: Record<string, { disabled?: boolean }> };
    expect(doc.mcpServers.demo?.disabled).toBe(true);
    expect(doc.mcpServers.demo).toBeDefined();
  });

  it("creates and reveals the settings file that holds MCP, hooks and plugins", async () => {
    const res = await app.app.inject({ method: "POST", url: "/api/extensions/config-file", payload: { family: "mcp" } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { path: string };
    expect(body.path).toBe(path.join(app.ctx.userHome, ".harness", "settings.json"));
    expect(fs.existsSync(body.path)).toBe(true);
  });

  it("reveals the skills folder, which holds a skill per directory", async () => {
    const res = await app.app.inject({ method: "POST", url: "/api/extensions/config-file", payload: { family: "skills" } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { path: string };
    expect(body.path).toBe(path.join(app.ctx.userHome, ".harness", "skills"));
    expect(fs.statSync(body.path).isDirectory()).toBe(true);
  });

  it("rejects an unknown family", async () => {
    const res = await app.app.inject({ method: "POST", url: "/api/extensions/config-file", payload: { family: "nope" } });
    expect(res.statusCode).toBe(400);
  });
});

describe("extensions really load from disk, not from a stub", () => {
  const app = makeTestApp();
  afterAll(async () => {
    await app.app.close();
  });

  it("lists a skill written to the workspace's .harness/skills", async () => {
    const dir = path.join(app.workspace, ".harness", "skills", "demo-review");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      ["---", 'name: "demo-review"', 'description: "Reviews a change for bugs"', "---", "", "# Demo review", ""].join("\n"),
      "utf-8",
    );

    const res = await app.app.inject({ method: "GET", url: "/api/extensions" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { skills: Array<{ id: string; description: string; source: string }> };
    const found = body.skills.find((s) => s.id === "demo-review");
    expect(found).toBeDefined();
    expect(found?.description).toBe("Reviews a change for bugs");
    expect(found?.source).toBe("project");
  });

  it("lists a custom command written to the workspace's .harness/commands", async () => {
    const dir = path.join(app.workspace, ".harness", "commands");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "demo-command.md"), "---\ndescription: Runs the demo\n---\n\nDo the demo.\n", "utf-8");

    const res = await app.app.inject({ method: "GET", url: "/api/extensions" });
    const body = res.json() as { commands: Array<{ name: string; description: string }> };
    const found = body.commands.find((c) => c.name === "demo-command");
    expect(found).toBeDefined();
    expect(found?.description).toBe("Runs the demo");
  });

  it("lists a user-configured MCP server from ~/.harness/settings.json", async () => {
    const file = path.join(app.ctx.userHome, ".harness", "settings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ mcpServers: { "demo-server": { type: "stdio", command: "node", args: ["-e", ""] } } }, null, 2) + "\n",
      "utf-8",
    );
    app.ctx.mcp.load();

    const res = await app.app.inject({ method: "GET", url: "/api/mcp" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { servers: Array<{ name: string }> };
    expect(body.servers.map((s) => s.name)).toContain("demo-server");
  });
});
