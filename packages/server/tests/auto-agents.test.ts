/**
 * A CLI agent the table doesn't know is set up from its own --help.
 */
import { describe, expect, it } from "vitest";
import { defFromHelp } from "../src/agents.js";

describe("auto-detected CLI agents", () => {
  it("one with a print mode and a model flag runs headless on a chosen model", () => {
    const def = defFromHelp("kimi", "Usage: kimi [options]\n  -p, --print <prompt>   Run once and print\n  -m, --model <id>       Model to use\n");
    expect(def?.id).toBe("auto-kimi");
    expect(def?.args("do it", "edit", "")).toEqual(["--print", "do it"]);
    expect(def?.modelArgs?.("k2")).toEqual(["--model", "k2"]);
    expect(def?.acp).toBeUndefined();
  });

  it("one with an exec subcommand and ACP gets both ways in", () => {
    const def = defFromHelp("grok", "Commands:\n  exec    Run a task\n  acp     Start an ACP server\nOptions:\n  --model <m>\n");
    expect(def?.args("task", "edit", "")).toEqual(["exec", "task"]);
    expect(def?.acp?.args).toEqual(["acp"]);
  });

  it("one that only speaks ACP is ACP-only", () => {
    const def = defFromHelp("vibe", "Options:\n  --experimental-acp   Speak ACP over stdio\n");
    expect(def?.acp?.args).toEqual(["--experimental-acp"]);
    expect(def?.acpOnly).toBe(true);
  });

  it("an interactive-only program is not an agent Harness-Studio can send prompts to", () => {
    expect(defFromHelp("freebuff", "Usage: freebuff [options] [command]\n  --continue  Continue\n  --cwd <dir>\n")).toBeNull();
  });
});

describe("lean runs", () => {
  it("OpenCode's MCP servers are switched off for a routed run only, through the environment", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { leanConfig, agentEnv } = await import("../src/agents.js");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-lean-"));
    fs.mkdirSync(path.join(cwd, ".opencode"));
    fs.writeFileSync(path.join(cwd, ".opencode", "opencode.json"), '{\n  // a comment\n  "mcp": { "github": {}, "docker": {}, "neon": { "type": "remote", "url": "https://mcp.example" } }\n}\n');
    const lean = leanConfig("opencode", cwd);
    const mcp = (JSON.parse(lean!.OPENCODE_CONFIG_CONTENT!) as { mcp: Record<string, { enabled: boolean }> }).mcp;
    // Whole entries: OpenCode 2 drops one that says no more than "enabled: false" and starts the server after all.
    expect(mcp.github).toEqual({ type: "local", command: ["off"], enabled: false });
    expect(mcp.neon).toEqual({ type: "remote", url: "http://127.0.0.1:9", enabled: false });
    expect(mcp.docker).toEqual({ type: "local", command: ["off"], enabled: false });
    expect(agentEnv("opencode", cwd).OPENCODE_CONFIG_CONTENT).toBe(lean!.OPENCODE_CONFIG_CONTENT);
    // Other agents, and plain calls, are unchanged; the user's files are never written.
    expect(leanConfig("codex", cwd)).toBeNull();
    expect(agentEnv().OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(fs.readFileSync(path.join(cwd, ".opencode", "opencode.json"), "utf8")).toContain("// a comment");
  });
});

describe("lean runs", () => {
  it("OpenCode's MCP servers are switched off for a routed run only, through the environment", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { leanConfig, agentEnv } = await import("../src/agents.js");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-lean-"));
    fs.mkdirSync(path.join(cwd, ".opencode"));
    fs.writeFileSync(path.join(cwd, ".opencode", "opencode.json"), '{\n  // a comment\n  "mcp": { "github": {}, "docker": {}, "neon": { "type": "remote", "url": "https://mcp.example" } }\n}\n');
    const lean = leanConfig("opencode", cwd);
    const mcp = (JSON.parse(lean!.OPENCODE_CONFIG_CONTENT!) as { mcp: Record<string, { enabled: boolean }> }).mcp;
    // Whole entries: OpenCode 2 drops one that says no more than "enabled: false" and starts the server after all.
    expect(mcp.github).toEqual({ type: "local", command: ["off"], enabled: false });
    expect(mcp.neon).toEqual({ type: "remote", url: "http://127.0.0.1:9", enabled: false });
    expect(mcp.docker).toEqual({ type: "local", command: ["off"], enabled: false });
    expect(agentEnv("opencode", cwd).OPENCODE_CONFIG_CONTENT).toBe(lean!.OPENCODE_CONFIG_CONTENT);
    // Other agents, and plain calls, are unchanged; the user's files are never written.
    expect(leanConfig("codex", cwd)).toBeNull();
    expect(agentEnv().OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(fs.readFileSync(path.join(cwd, ".opencode", "opencode.json"), "utf8")).toContain("// a comment");
  });
});
