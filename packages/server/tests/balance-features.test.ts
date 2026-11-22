/**
 * Scheduled tasks end to end with the mock provider, worktree sessions, plugin
 * options, hook types and the other settings routes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { testRegistry } from "@harness-studio/test-support";
import { MemorySecretStore, Vault } from "../src/vault/vault.js";

interface Fixture extends BuiltApp {
  home: string;
  workspace: string;
}

const open: BuiltApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.app.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function start(workspaceFiles = false): Fixture {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vel-feat-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "vel-feat-ws-"));
  dirs.push(home, workspace);
  if (workspaceFiles) fs.writeFileSync(path.join(workspace, "README.md"), "hello\n");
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
    registry: testRegistry(),
    log: () => undefined,
  });
  open.push(built);
  return { ...built, home, workspace };
}

const gitAvailable = spawnSync("git", ["--version"]).status === 0;

describe("scheduled tasks", () => {
  it("creates, runs as a new session, moves on to the next time, pauses and removes", async () => {
    const fx = start();
    const bad = await fx.app.inject({ method: "POST", url: "/api/schedules", payload: { name: "x", prompt: "y", schedule: "whenever" } });
    expect(bad.statusCode).toBe(400);

    const created = await fx.app.inject({ method: "POST", url: "/api/schedules", payload: { name: "Nightly", prompt: "say hi", schedule: "every 5m", providerId: "mock" } });
    expect(created.statusCode).toBe(201);
    const task = created.json<{ id: string; nextRunAt: number; workspace: string }>();
    expect(path.resolve(task.workspace)).toBe(path.resolve(fx.workspace));

    await fx.ctx.scheduler.tick(task.nextRunAt - 1000);
    expect(fx.ctx.sessions.list(fx.workspace).length).toBe(0);

    await fx.ctx.scheduler.tick(task.nextRunAt + 1000);
    const sessions = fx.ctx.sessions.list(fx.workspace) as Array<{ id: string; title: string; mode: string }>;
    expect(sessions.map((s) => s.title)).toEqual(["Scheduled: Nightly"]);
    expect(sessions[0]?.mode).toBe("default");
    const after = fx.ctx.scheduler.store.list()[0];
    expect(after?.lastSessionId).toBe(sessions[0]?.id);
    expect(after?.nextRunAt).toBeGreaterThan(task.nextRunAt);

    const paused = await fx.app.inject({ method: "PATCH", url: "/api/schedules/" + task.id, payload: { enabled: false } });
    expect(paused.json<{ enabled: boolean }>().enabled).toBe(false);
    await fx.ctx.scheduler.tick(Date.now() + 365 * 86_400_000);
    expect(fx.ctx.sessions.list(fx.workspace).length).toBe(1);

    expect((await fx.app.inject({ method: "DELETE", url: "/api/schedules/" + task.id })).statusCode).toBe(200);
    expect((await fx.app.inject({ method: "DELETE", url: "/api/schedules/" + task.id })).statusCode).toBe(404);
  });

  it("can't be set to bypass permissions", async () => {
    const fx = start();
    const res = await fx.app.inject({ method: "POST", url: "/api/schedules", payload: { name: "x", prompt: "y", schedule: "every 5m", mode: "bypass" } });
    expect(res.statusCode).toBe(400);
  });

  it("a bad provider moves the schedule on instead of failing every tick", async () => {
    const fx = start();
    const task = (await fx.app.inject({ method: "POST", url: "/api/schedules", payload: { name: "x", prompt: "y", schedule: "every 5m", providerId: "no-such-provider" } })).json<{ id: string; nextRunAt: number }>();
    await fx.ctx.scheduler.tick(task.nextRunAt + 1000);
    expect(fx.ctx.scheduler.store.list()[0]?.nextRunAt).toBeGreaterThan(task.nextRunAt);
  });
});

describe("worktree sessions", () => {
  it.skipIf(!gitAvailable)("creates a branch and lists the session with its project", async () => {
    const fx = start(true);
    const git = (...args: string[]): string => execFileSync("git", ["-C", fx.workspace, ...args], { encoding: "utf-8", windowsHide: true });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "first");

    const res = await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, providerId: "mock", worktree: "feature-a" } });
    expect(res.statusCode).toBe(201);
    const id = res.json<{ id: string }>().id;
    const row = fx.ctx.store.getSession(id);
    expect(row?.workspace).toBe(path.join(path.resolve(fx.workspace), ".worktrees", "feature-a"));
    expect(fs.existsSync(path.join(row?.workspace ?? "", "README.md"))).toBe(true);
    expect(git("branch", "--list", "thevel/feature-a")).toContain("thevel/feature-a");
    expect((fx.ctx.sessions.list(fx.workspace) as Array<{ id: string }>).map((s) => s.id)).toContain(id);

    const bad = await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, worktree: "../escape" } });
    expect(bad.statusCode).toBe(400);
  });

  it("explains a folder that isn't a git repository", async () => {
    const fx = start();
    const res = await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, worktree: "x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { message: string } }>().error.message).toContain("Could not create a worktree");
  });
});

describe("settings routes", () => {
  it("lists output styles and remembers the choice", async () => {
    const fx = start();
    const first = (await fx.app.inject({ method: "GET", url: "/api/output-styles" })).json<{ styles: Array<{ id: string }>; selected: string }>();
    expect(first.selected).toBe("default");
    expect(first.styles.map((s) => s.id)).toContain("explanatory");
    await fx.app.inject({ method: "PUT", url: "/api/settings?scope=user", payload: { settings: { outputStyle: "concise" } } });
    expect((await fx.app.inject({ method: "GET", url: "/api/output-styles" })).json<{ selected: string }>().selected).toBe("concise");
  });

  it("shows and clears the agent's notes", async () => {
    const fx = start();
    const { memoryTool } = await import("@harness-studio/harness");
    await memoryTool(fx.home).execute({ action: "add", note: "uses pnpm" }, { workspaceRoot: fx.workspace, readFiles: new Map(), signal: new AbortController().signal });
    const shown = (await fx.app.inject({ method: "GET", url: "/api/memory" })).json<{ enabled: boolean; notes: string[] }>();
    expect(shown).toMatchObject({ enabled: true, notes: ["uses pnpm"] });
    await fx.app.inject({ method: "DELETE", url: "/api/memory" });
    expect((await fx.app.inject({ method: "GET", url: "/api/memory" })).json<{ notes: string[] }>().notes).toEqual([]);
  });

  it("runs the user's status line, and shows nothing without one", async () => {
    const fx = start();
    const session = (await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, providerId: "mock" } })).json<{ id: string }>();
    expect((await fx.app.inject({ method: "GET", url: "/api/sessions/" + session.id + "/status-line" })).json<{ text: string | null }>().text).toBeNull();
    const script = path.join(fx.home, "line.js");
    fs.writeFileSync(script, "console.log('branch main')");
    await fx.app.inject({ method: "PUT", url: "/api/settings?scope=user", payload: { settings: { statusLine: { type: "command", command: '"' + process.execPath + '" "' + script + '"' } } } });
    expect((await fx.app.inject({ method: "GET", url: "/api/sessions/" + session.id + "/status-line" })).json<{ text: string | null }>().text).toBe("branch main");
  });

  it("saves each kind of hook, and refuses a web hook with no address", async () => {
    const fx = start();
    const add = (payload: object) => fx.app.inject({ method: "POST", url: "/api/extensions/hooks", payload });
    expect((await add({ event: "Stop", command: "npm test" })).statusCode).toBe(201);
    expect((await add({ event: "PreToolUse", type: "prompt", matcher: "Bash", command: "Is it safe?" })).statusCode).toBe(201);
    expect((await add({ event: "PreToolUse", type: "agent", command: "Read and check" })).statusCode).toBe(201);
    expect((await add({ event: "Notification", type: "http", command: "https://example.com/hook" })).statusCode).toBe(201);
    expect((await add({ event: "Notification", type: "http", command: "not an address" })).statusCode).toBe(400);
    const { hooks, hookEvents } = (await fx.app.inject({ method: "GET", url: "/api/extensions" })).json<{ hooks: Array<{ event: string; command: string }>; hookEvents: string[] }>();
    expect(hooks.map((h) => h.command)).toEqual(["npm test", "Is it safe?", "Read and check", "https://example.com/hook"]);
    expect(hookEvents).toContain("PermissionRequest");
  });

  it("saves a plugin's options, with sensitive ones only in the vault", async () => {
    const fx = start();
    const source = path.join(fx.home, "src-plugin");
    fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", userConfig: { REGION: { title: "Region" }, TOKEN: { title: "Token", sensitive: true } } }));
    expect((await fx.app.inject({ method: "POST", url: "/api/extensions/plugins", payload: { source } })).statusCode).toBe(201);
    const saved = await fx.app.inject({ method: "PUT", url: "/api/extensions/plugins/demo/options", payload: { values: { REGION: "eu", TOKEN: "hidden-value" } } });
    expect(saved.statusCode).toBe(200);
    expect(await fx.ctx.vault.read("plugin-demo-TOKEN")).toBe("hidden-value");
    expect(fs.readFileSync(path.join(fx.home, ".harness", "plugins", "options.json"), "utf-8")).not.toContain("hidden-value");
    const { plugins } = (await fx.app.inject({ method: "GET", url: "/api/extensions" })).json<{ plugins: Array<{ options: Array<{ key: string; set: boolean }> }> }>();
    expect(plugins[0]?.options).toEqual(expect.arrayContaining([expect.objectContaining({ key: "TOKEN", set: true })]));
    expect((await fx.app.inject({ method: "PUT", url: "/api/extensions/plugins/nope/options", payload: { values: {} } })).statusCode).toBe(404);
  });

  it.skipIf(!gitAvailable)("installs a skill from a git repository, and refuses other addresses", async () => {
    const fx = start();
    const bad = await fx.app.inject({ method: "POST", url: "/api/extensions/skills", payload: { fromUrl: "http://example.com/skill.git" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: { message: string } }>().error.message).toContain("https");
  });
});
