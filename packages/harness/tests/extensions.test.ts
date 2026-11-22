/**
 * Plugins, hook-format compatibility, and the Claude Code config import. Every
 * test uses a throwaway home directory, never the developer's real one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  enabledPluginComponents,
  installPlugin,
  listPlugins,
  removePlugin,
  setPluginEnabled,
} from "../src/plugins/plugins.js";
import { applyClaudeImport, scanClaudeConfig } from "../src/compat/claude-import.js";
import { hookMatcherMatches, normalizeHookSettings, parseHookStdout } from "../src/hooks/events.js";
import { runHook } from "../src/hooks/runner.js";
import { scanSkillCatalog, skillRoots } from "../src/skills/skills.js";
import { commandRoots, loadCustomCommands } from "../src/commands/custom.js";

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf-8");
}

let home: string;
let workspace: string;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-ext-"));
  home = path.join(root, "home");
  workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
});

function makePlugin(dir: string, name = "demo"): string {
  const root = path.join(dir, name);
  write(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.2.0", description: "A demo" }));
  write(path.join(root, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Reviews\n---\nBody\n");
  write(path.join(root, "commands", "deploy.md"), "---\ndescription: Deploys\n---\nDeploy $ARGUMENTS\n");
  write(path.join(root, "agents", "helper.md"), "---\nname: helper\ndescription: Helps\n---\nHelp\n");
  write(path.join(root, "hooks", "hooks.json"), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/check.js" }] }] },
  }));
  write(path.join(root, ".mcp.json"), JSON.stringify({
    mcpServers: { tools: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } },
  }));
  write(path.join(root, "node_modules", "junk", "index.js"), "x");
  return root;
}

describe("plugins", () => {
  it("installs a plugin in the documented layout and counts its parts", () => {
    const info = installPlugin(home, makePlugin(path.join(home, "src")));
    expect(info).toMatchObject({ name: "demo", version: "1.2.0", skills: 1, commands: 1, agents: 1, hooks: 1, enabled: true });
    expect(info.mcpServers).toEqual(["tools"]);
    expect(fs.existsSync(path.join(info.root, "node_modules"))).toBe(false);
  });

  it("contributes namespaced skills and commands, and resolves its root in hooks and MCP", () => {
    const info = installPlugin(home, makePlugin(path.join(home, "src")));
    const parts = enabledPluginComponents(home);

    const skills = scanSkillCatalog(parts.skillRoots);
    expect(skills.bodies.has("demo/review")).toBe(true);
    expect(loadCustomCommands(parts.commandRoots).commands.has("demo:deploy")).toBe(true);
    expect(parts.agentDirs).toHaveLength(1);

    expect(parts.hooks[0]?.command).toBe("node " + info.root + "/check.js");
    expect(parts.hooks[0]?.pluginRoot).toBe(info.root);
    const server = parts.mcpServers["plugin_demo_tools"];
    expect(server?.type).toBe("stdio");
    expect(server?.type === "stdio" ? server.args : []).toEqual([info.root + "/server.js"]);
  });

  it("contributes nothing while disabled, and is gone after removal", () => {
    installPlugin(home, makePlugin(path.join(home, "src")));
    setPluginEnabled(home, "demo", false);
    expect(listPlugins(home)[0]?.enabled).toBe(false);
    const parts = enabledPluginComponents(home);
    expect(parts.hooks).toHaveLength(0);
    expect(parts.mcpServers).toEqual({});

    expect(removePlugin(home, "demo")).toBe(true);
    expect(listPlugins(home)).toHaveLength(0);
  });

  it("rejects a folder that is not a plugin", () => {
    fs.mkdirSync(path.join(home, "plain"));
    expect(() => installPlugin(home, path.join(home, "plain"))).toThrow(/Not a plugin/);
  });

  it("ignores component paths that escape the plugin", () => {
    const root = path.join(home, "src", "sneaky");
    write(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sneaky", skills: "../../outside" }));
    write(path.join(home, "outside", "evil", "SKILL.md"), "---\nname: evil\ndescription: x\n---\n");
    expect(installPlugin(home, root).skills).toBe(0);
  });
});

describe("hook compatibility", () => {
  it("reads the nested settings form and reports what it cannot run", () => {
    const { hooks, skipped } = normalizeHookSettings({
      PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "lint", timeout: 5 }, { type: "some-future-type" }] }],
      SomeFutureEvent: [{ hooks: [{ type: "command", command: "x" }] }],
    });
    expect(hooks).toEqual([{ event: "PreToolUse", matcher: "Edit|Write", command: "lint", timeout: 5, shell: true }]);
    expect(skipped).toHaveLength(2);
  });

  it("still reads the flat array form", () => {
    const { hooks } = normalizeHookSettings([{ event: "Stop", command: "done" }]);
    expect(hooks[0]).toMatchObject({ event: "Stop", command: "done", timeout: 15 });
  });

  it("matches alternation, regex and glob tool names", () => {
    expect(hookMatcherMatches("Edit|Write", "Write")).toBe(true);
    expect(hookMatcherMatches("Edit|Write", "Read")).toBe(false);
    expect(hookMatcherMatches("mcp__memory__.*", "mcp__memory__save")).toBe(true);
    expect(hookMatcherMatches("*", "Anything")).toBe(true);
    expect(hookMatcherMatches("Bash*", "BashOutput")).toBe(true);
    expect(hookMatcherMatches("Bash", "BashOutput")).toBe(false);
    expect(hookMatcherMatches("(unclosed", "(unclosed")).toBe(true);
  });

  it("understands the nested JSON decision output", () => {
    expect(parseHookStdout(JSON.stringify({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" },
    }))).toMatchObject({ decision: "block", reason: "no" });
    expect(parseHookStdout(JSON.stringify({
      hookSpecificOutput: { updatedInput: { a: 1 }, additionalContext: "ctx" },
    }))).toMatchObject({ updatedInput: { a: 1 }, additionalContext: "ctx" });
    expect(parseHookStdout(JSON.stringify({ continue: false, stopReason: "halt" }))).toMatchObject({ decision: "block", reason: "halt" });
    expect(parseHookStdout("plain text").additionalContext).toBe("plain text");
  });

  it("runs a shell-line hook with the documented stdin fields", async () => {
    const script = path.join(workspace, "echo.cjs");
    write(script, `let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(JSON.stringify({additionalContext:[j.hook_event_name,j.tool_name,j.session_id,process.env.CLAUDE_PROJECT_DIR?"dir":""].join(",")}))})`);
    const result = await runHook(
      { event: "PreToolUse", command: 'node "' + script + '"', timeout: 20, shell: true },
      { event: "PreToolUse", sessionId: "s1", cwd: workspace, timestamp: "t", toolName: "Bash" },
      { sessionId: "s1", cwd: workspace },
    );
    expect(result.status).toBe("ok");
    expect(result.status === "ok" ? result.output?.additionalContext : "").toBe("PreToolUse,Bash,s1,dir");
  });
});

describe("live compatibility roots", () => {
  it("reads skills and commands from ~/.claude without an import", () => {
    write(path.join(home, ".claude", "skills", "pack", "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidies\n---\nBody\n");
    write(path.join(home, ".claude", "commands", "ship.md"), "Ship it\n");
    expect(scanSkillCatalog(skillRoots(workspace, home)).bodies.has("pack/skills/tidy")).toBe(true);
    expect(loadCustomCommands(commandRoots(workspace, home)).commands.has("ship")).toBe(true);
  });
});

describe("Claude Code import", () => {
  const token = "ghp_" + "a".repeat(30);

  function seedConfig(): void {
    write(path.join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "never@read.test" },
      mcpServers: {
        github: { command: "npx", args: ["-y", "gh"], env: { GITHUB_TOKEN: token, MODE: "fast" } },
        remote: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer " + token } },
        socket: { type: "ws", url: "wss://example.test" },
        leaky: { command: "tool", args: ["--token", token] },
      },
    }));
    write(path.join(home, ".claude", "settings.json"), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "fmt" }] }] },
      permissions: { allow: ["Bash(git status)"], deny: ["Read(.env)"], ask: ["Bash(rm *)"] },
    }));
    write(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ secret: "credential-file-contents" }));
    write(path.join(home, ".claude", "CLAUDE.md"), "# Global memory\n");
  }

  it("previews names only, with no secret values", () => {
    seedConfig();
    const preview = scanClaudeConfig(home, workspace);
    const text = JSON.stringify(preview);
    expect(text).not.toContain(token);
    expect(text).not.toContain("credential-file-contents");
    expect(text).not.toContain("never@read.test");
    expect(preview.mcpServers.find((s) => s.name === "github")?.secretFields).toEqual(["env.GITHUB_TOKEN"]);
    expect(preview.mcpServers.find((s) => s.name === "socket")?.problem).toBeDefined();
    expect(preview.mcpServers.find((s) => s.name === "leaky")?.problem).toBeDefined();
    expect(preview.permissions).toEqual({ allow: 1, deny: 1, ask: 1 });
    expect(preview.memory).toBe(true);
  });

  it("writes nothing that was not selected", async () => {
    seedConfig();
    await applyClaudeImport({}, { home, workspace, storeSecret: async () => {} });
    expect(fs.existsSync(path.join(home, ".harness", "settings.json"))).toBe(false);
  });

  it("moves credentials to the vault and leaves only references on disk", async () => {
    seedConfig();
    const vault = new Map<string, string>();
    const report = await applyClaudeImport(
      { mcpServers: ["github", "remote", "socket", "leaky"], hooks: true, permissions: true, memory: true },
      { home, workspace, storeSecret: async (k, v) => void vault.set(k, v) },
    );
    expect(report.mcpServers).toEqual(["github", "remote"]);
    expect(report.secretsMoved).toBe(2);
    expect(report.hooks).toBe(1);
    expect(report.permissions).toBe(2);
    expect(report.memory).toBe(true);
    expect(report.notes.join(" ")).toContain("socket");
    expect(report.notes.join(" ")).toContain("leaky");

    const raw = fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8");
    expect(raw).not.toContain(token);
    const doc = JSON.parse(raw) as { mcpServers: Record<string, { type: string; env?: Record<string, string>; headers?: Record<string, string> }> };
    expect(doc.mcpServers.github?.type).toBe("stdio");
    expect(doc.mcpServers.github?.env?.MODE).toBe("fast");
    expect(doc.mcpServers.github?.env?.GITHUB_TOKEN).toMatch(/^\$\{secret:mcp-github-env-GITHUB_TOKEN\}$/);
    expect(doc.mcpServers.remote?.type).toBe("streamable-http");
    expect([...vault.values()]).toContain(token);
    expect(fs.existsSync(path.join(home, ".harness", "AGENTS.md"))).toBe(true);
  });

  it("does not duplicate hooks or overwrite memory when run twice", async () => {
    seedConfig();
    const options = { home, workspace, storeSecret: async () => {} };
    await applyClaudeImport({ hooks: true, memory: true }, options);
    write(path.join(home, ".harness", "AGENTS.md"), "# Mine\n");
    const second = await applyClaudeImport({ hooks: true, memory: true }, options);
    expect(second.hooks).toBe(0);
    expect(second.memory).toBe(false);
    expect(fs.readFileSync(path.join(home, ".harness", "AGENTS.md"), "utf-8")).toBe("# Mine\n");
  });
});
