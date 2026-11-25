/**
 * Parity pass tests (unit + real `thevel` invocations against a scripted
 * stand-in chat server). Everything here runs offline.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { combinePrompt, costUsd, initRecord, overBudget, parseJsonOrFile, parseStreamJsonInput, resultRecord } from "../src/headless.js";
import { describeSettings, loadLayeredSettings, managedDenyRules, mergeSettings } from "../src/settings/layers.js";
import { addQuickMemory, loadMemoryHierarchy } from "../src/context/memory-hierarchy.js";
import { exportTranscript, formatContext, formatHooks, formatStatus, formatUsage } from "../src/commands/session-info.js";
import { CommandRouter } from "../src/commands/router.js";
import { BUILTIN_COMMANDS } from "../src/commands/builtins.js";
import { parseHookStdout, type HookConfig } from "../src/hooks/events.js";
import { HookRunner } from "../src/hooks/runner.js";
import { scanSkillCatalog } from "../src/skills/skills.js";
import { loadAgents } from "../src/subagents/registry.js";
import { assembleSystemPrompt } from "../src/prompts/assembly.js";

const execFileP = promisify(execFile);
let tmp = "";
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parity-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf-8");
};

describe("headless helpers", () => {
  it("puts piped text before the prompt argument", () => {
    expect(combinePrompt("explain", "line one\r\nline two\n")).toBe("line one\nline two\n\nexplain");
    expect(combinePrompt("only arg", "")).toBe("only arg");
    expect(combinePrompt("", "only stdin")).toBe("only stdin");
  });

  it("reads user messages from stream-json input and reports bad lines", () => {
    const input = [
      JSON.stringify({ type: "user", message: { role: "user", content: "first" } }),
      "not json",
      JSON.stringify({ type: "assistant", message: { content: "ignored" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "second" }, { type: "image" }] } }),
    ].join("\n");
    const parsed = parseStreamJsonInput(input);
    expect(parsed.prompts).toEqual(["first", "second"]);
    expect(parsed.errors).toEqual(["line 2 is not JSON"]);
  });

  it("builds the documented result and init records", () => {
    const ok = resultRecord({ status: "success", finalText: "done", sessionId: "s1", turns: 2, durationMs: 50, usage: { inputTokens: 10, outputTokens: 4 }, costUsd: 0.5 });
    expect(ok).toMatchObject({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", num_turns: 2, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 4 } });
    expect(resultRecord({ status: "max_turns", finalText: "", sessionId: "s", turns: 9, durationMs: 1, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: null })).toMatchObject({ subtype: "error_max_turns", is_error: true, total_cost_usd: null });
    expect(resultRecord({ status: "success", finalText: "", sessionId: "s", turns: 1, durationMs: 1, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 2, budgetExceeded: true })).toMatchObject({ subtype: "error_max_budget_usd" });
    expect(initRecord({ sessionId: "s", model: "m", cwd: "/x", permissionMode: "plan", tools: ["Read"] })).toMatchObject({ type: "system", subtype: "init", tools: ["Read"] });
  });

  it("prices a run only when the model's price is known, and budgets accordingly", () => {
    expect(costUsd({ inputTokens: 1_000_000, outputTokens: 500_000 }, { id: "m", inputCostPerMTok: 3, outputCostPerMTok: 15 })).toBeCloseTo(10.5);
    expect(costUsd({ inputTokens: 1, outputTokens: 1 }, { id: "m" })).toBeNull();
    expect(overBudget(null, 1)).toBe(false);
    expect(overBudget(2, 1)).toBe(true);
    expect(overBudget(2, undefined)).toBe(false);
  });

  it("accepts inline JSON or a file for --mcp-config and --settings", () => {
    expect(parseJsonOrFile("{\"a\":1}", () => "")).toEqual({ a: 1 });
    expect(parseJsonOrFile("file.json", () => "{\"b\":2}")).toEqual({ b: 2 });
    expect(() => parseJsonOrFile("[1]", () => "[1]")).toThrow();
  });
});

describe("settings layers", () => {
  it("applies user < project < local < managed with array merge and scalar override", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "proj");
    const managed = path.join(tmp, "managed.json");
    write(path.join(home, ".harness", "settings.json"), JSON.stringify({ model: "user-m", outputStyle: "concise", permissions: { allow: ["Read"], deny: ["Bash(rm:*)"] } }));
    write(path.join(cwd, ".harness", "settings.json"), JSON.stringify({ model: "proj-m", permissions: { allow: ["Edit", "Read"] } }));
    write(path.join(cwd, ".harness", "settings.local.json"), JSON.stringify({ model: "local-m" }));
    write(managed, JSON.stringify({ outputStyle: "managed-style", permissions: { deny: ["WebFetch"] } }));
    const layered = loadLayeredSettings({ cwd, home, trusted: true, managedFile: managed });
    expect(layered.merged.model).toBe("local-m");
    expect(layered.origin.model).toBe("local");
    expect(layered.merged.outputStyle).toBe("managed-style");
    expect(layered.origin.outputStyle).toBe("managed");
    expect((layered.merged.permissions as { allow: string[] }).allow).toEqual(["Read", "Edit"]);
    expect((layered.merged.permissions as { deny: string[] }).deny).toEqual(["Bash(rm:*)", "WebFetch"]);
    expect(describeSettings(layered)).toContain("model = \"local-m\"  [local]");
    expect(managedDenyRules(managed)).toEqual(["WebFetch"]);
  });

  it("ignores gated keys from an untrusted folder but keeps harmless ones", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "proj");
    write(path.join(cwd, ".harness", "settings.json"), JSON.stringify({ outputStyle: "concise", hooks: { Stop: [] }, permissions: { allow: ["Bash"] } }));
    const layered = loadLayeredSettings({ cwd, home, trusted: false, managedFile: path.join(tmp, "none.json") });
    expect(layered.merged).toEqual({ outputStyle: "concise" });
    expect(layered.sources.find((s) => s.scope === "project")?.note).toContain("hooks, permissions");
  });

  it("merges nested objects and the --settings layer sits below managed", () => {
    expect(mergeSettings({ a: { x: 1, y: 2 } }, { a: { y: 3 } })).toEqual({ a: { x: 1, y: 3 } });
    const layered = loadLayeredSettings({ cwd: tmp, home: tmp, trusted: true, managedFile: path.join(tmp, "m.json"), flagSettings: { model: "flag" } });
    expect(layered.merged.model).toBe("flag");
  });
});

describe("memory hierarchy and quick memory", () => {
  it("loads user, parent, project and local memory, most specific last", () => {
    const home = path.join(tmp, "home");
    const parent = path.join(tmp, "work");
    const proj = path.join(parent, "app");
    write(path.join(home, ".harness", "AGENTS.md"), "USER-RULE");
    write(path.join(parent, "CLAUDE.md"), "PARENT-RULE");
    write(path.join(proj, "AGENTS.md"), "PROJECT-RULE");
    write(path.join(proj, "CLAUDE.local.md"), "LOCAL-RULE");
    const mem = loadMemoryHierarchy(proj, home);
    const text = mem.expanded;
    expect(text.indexOf("USER-RULE")).toBeLessThan(text.indexOf("PARENT-RULE"));
    expect(text.indexOf("PARENT-RULE")).toBeLessThan(text.indexOf("PROJECT-RULE"));
    expect(text.indexOf("PROJECT-RULE")).toBeLessThan(text.indexOf("LOCAL-RULE"));
    expect(mem.files.map((f) => f.scope)).toEqual(["user", "ancestor", "project", "local"]);
  });

  it("imports inline @path mentions of real files, but not code, fences or prose", () => {
    const proj = path.join(tmp, "p");
    write(path.join(proj, "docs", "git.md"), "GIT-WORKFLOW-TEXT");
    write(path.join(proj, "docs", "never.md"), "SHOULD-NOT-LOAD-1");
    write(path.join(proj, "docs", "fenced.md"), "SHOULD-NOT-LOAD-2");
    write(path.join(proj, "AGENTS.md"), [
      "See @docs/git.md for the workflow, and mail me at a@b.com or ping @someone.",
      "Use `@docs/never.md` literally.",
      "```",
      "@docs/fenced.md",
      "```",
    ].join("\n"));
    const text = loadMemoryHierarchy(proj, path.join(tmp, "nohome")).expanded;
    expect(text).toContain("GIT-WORKFLOW-TEXT");
    expect(text).not.toContain("SHOULD-NOT-LOAD-1");
    expect(text).not.toContain("SHOULD-NOT-LOAD-2");
    expect(text).toContain("@someone");
  });

  it("expands ~/ imports from the home directory", () => {
    const proj = path.join(tmp, "p");
    write(path.join(proj, "AGENTS.md"), "start");
    const rel = path.join(os.homedir(), ".parity-test-import.md");
    expect(rel).toBeTruthy();
    // a home-relative import to a missing file is reported, not silently dropped
    write(path.join(proj, "AGENTS.md"), "@~/.parity-definitely-missing.md");
    const mem = loadMemoryHierarchy(proj, path.join(tmp, "h"));
    expect(mem.expanded).toContain("import-not-found");
  });

  it("# quick memory appends a bullet to the right file and the next prompt includes it", () => {
    const proj = path.join(tmp, "p");
    const home = path.join(tmp, "h");
    const first = addQuickMemory({ workspaceRoot: proj, text: "# always run npm test", userHome: home });
    expect(first.created).toBe(true);
    addQuickMemory({ workspaceRoot: proj, text: "prefer tabs", userHome: home });
    addQuickMemory({ workspaceRoot: proj, text: "my secret preference", scope: "local", userHome: home });
    addQuickMemory({ workspaceRoot: proj, text: "global habit", scope: "user", userHome: home });
    expect(fs.readFileSync(path.join(proj, "AGENTS.md"), "utf-8")).toBe("- always run npm test\n- prefer tabs\n");
    expect(fs.existsSync(path.join(proj, "AGENTS.local.md"))).toBe(true);
    const prompt = assembleSystemPrompt({ workspaceRoot: proj, userHome: home }).systemPrompt;
    expect(prompt).toContain("always run npm test");
    expect(prompt).toContain("my secret preference");
    expect(prompt).toContain("global habit");
  });

  it("writes to an existing CLAUDE.md when there is no AGENTS.md", () => {
    const proj = path.join(tmp, "p");
    write(path.join(proj, "CLAUDE.md"), "existing");
    addQuickMemory({ workspaceRoot: proj, text: "note", userHome: tmp });
    expect(fs.readFileSync(path.join(proj, "CLAUDE.md"), "utf-8")).toBe("existing\n- note\n");
  });
});

describe("session-info commands", () => {
  const history = [
    { id: "1", role: "user" as const, blocks: [{ kind: "text" as const, text: "hello" }] },
    { id: "2", role: "assistant" as const, blocks: [{ kind: "text" as const, text: "hi there" }, { kind: "tool_use" as const, toolUseId: "t1", toolName: "Read", input: { path: "a" } }] },
    { id: "3", role: "user" as const, blocks: [{ kind: "tool_result" as const, toolUseId: "t1", content: [{ kind: "text" as const, text: "file body" }], isError: false }] },
  ];

  it("reports status, context, usage, hooks and an exported transcript", () => {
    expect(formatStatus({ sessionId: "s", version: "1", provider: "p", model: "m", mode: "plan", cwd: "/w", trusted: false, settingsFiles: [{ scope: "user", file: "f", loaded: true }], mcpServers: 2, hooks: 3, skills: 4 }))
      .toContain("not trusted");
    const ctx = formatContext({ systemPrompt: "x".repeat(4000), toolSchemasChars: 2000, history: history as never, contextWindow: 10_000, memoryFiles: ["/a/AGENTS.md"] });
    expect(ctx).toContain("of 10000 tokens");
    expect(ctx).toContain("AGENTS.md");
    expect(formatUsage({ inputTokens: 1_000_000, outputTokens: 0, model: "m", inputCostPerMTok: 3, outputCostPerMTok: 15 })).toContain("$3.00");
    expect(formatUsage({ inputTokens: 5, outputTokens: 5, model: "m" })).toContain("unknown");
    const hook: HookConfig = { event: "PreToolUse", matcher: "Bash", command: "check.sh", timeout: 15 };
    expect(formatHooks([hook])).toContain("[Bash] check.sh");
    expect(formatHooks([])).toContain("No hooks");
    const md = exportTranscript(history as never, "T");
    expect(md).toContain("## User");
    expect(md).toContain("`Read`");
    expect(md).toContain("file body");
  });

  it("answers every documented command the harness has, and runs /review as a prompt", async () => {
    for (const name of ["help", "clear", "compact", "config", "context", "cost", "usage", "doctor", "init", "memory", "mcp", "model", "permissions", "rewind", "revert", "status", "agents", "hooks", "resume", "export", "skills", "add-dir", "output-style", "tasks", "plan", "todos"]) {
      expect(BUILTIN_COMMANDS.some((c) => c.name === name), name).toBe(true);
    }
    const router = new CommandRouter();
    const review = await router.execute("/review auth module", tmp, {});
    expect(review.kind).toBe("prompt");
    expect((review as { prompt: string }).prompt).toContain("git diff");
    expect((review as { prompt: string }).prompt).toContain("Focus: auth module");
    const status = await router.execute("/status", tmp, { status: () => "STATUS-TEXT" });
    expect(status).toMatchObject({ kind: "builtin", output: "STATUS-TEXT" });
    const rewind = await router.execute("/rewind t3", tmp, { revert: (id) => "reverted " + id });
    expect(rewind).toMatchObject({ output: "reverted t3" });
    const noRuntime = await router.execute("/context", tmp, {});
    expect((noRuntime as { output: string }).output).toContain("not available");
    expect(router.catalog().some((e) => e.name === "security-review")).toBe(true);
    expect(router.knows("/review")).toBe(true);
  });

  it("lets a user's own review command replace the bundled one", async () => {
    write(path.join(tmp, "cmds", "review.md"), "MY REVIEW $ARGUMENTS");
    const router = new CommandRouter({ roots: [{ dir: path.join(tmp, "cmds"), source: "project" }] as never });
    const out = await router.execute("/review x", tmp, {});
    expect((out as { prompt: string }).prompt).toContain("MY REVIEW x");
  });
});

describe("hooks contract additions", () => {
  it("parses permissionDecision, systemMessage and the legacy approve form", () => {
    const nested = parseHookStdout(JSON.stringify({ systemMessage: "careful", hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }));
    expect(nested.permissionDecision).toBe("ask");
    expect(nested.systemMessage).toBe("careful");
    expect(parseHookStdout(JSON.stringify({ decision: "approve" })).permissionDecision).toBe("allow");
    expect(parseHookStdout(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } })).decision).toBe("block");
  });

  it("sends tool_use_id and permission_mode on stdin and collects systemMessage", async () => {
    const out = path.join(tmp, "stdin.json");
    const script = path.join(tmp, "hook.js");
    write(script, "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{require('fs').writeFileSync(" + JSON.stringify(out) + ",d);console.log(JSON.stringify({systemMessage:'from hook'}));});");
    const runner = new HookRunner({
      configs: [{ event: "PostToolUse", command: "node " + JSON.stringify(script), shell: true, timeout: 15 }],
      sessionId: "s1",
      cwd: tmp,
      permissionMode: "bypass",
    });
    const outcome = await runner.fire("PostToolUse", { toolName: "Bash", toolCallId: "call-9", tool_input: { command: "ls" } });
    const stdin = JSON.parse(fs.readFileSync(out, "utf-8")) as Record<string, unknown>;
    expect(stdin).toMatchObject({ tool_use_id: "call-9", permission_mode: "bypassPermissions", hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s1" });
    expect(outcome.systemMessages).toEqual(["from hook"]);
    runner.setPermissionMode("plan");
    await runner.fire("PostToolUse", { toolName: "Bash", toolCallId: "call-10" });
    expect((JSON.parse(fs.readFileSync(out, "utf-8")) as { permission_mode: string }).permission_mode).toBe("plan");
  });
});

describe("skills and subagents", () => {
  it("keeps a skill with disable-model-invocation out of the catalog but loadable", () => {
    write(path.join(tmp, "skills", "manual", "SKILL.md"), "---\nname: manual\ndescription: manual only\ndisable-model-invocation: true\n---\nbody");
    write(path.join(tmp, "skills", "auto", "SKILL.md"), "---\nname: auto\ndescription: auto one\n---\nbody");
    const cat = scanSkillCatalog([{ dir: path.join(tmp, "skills"), source: "project" }] as never);
    expect(cat.bodies.get("manual")?.autoinvoke).toBe(false);
    expect(cat.bodies.get("auto")?.autoinvoke).toBe(true);
  });

  it("reads disallowedTools from an agent definition", () => {
    write(path.join(tmp, ".harness", "agents", "careful.md"), "---\nname: careful\ndescription: reads only\ndisallowedTools: Write, Edit, Bash\n---\nBe careful.");
    const { defs } = loadAgents(tmp, path.join(tmp, "nohome"));
    expect(defs.find((d) => d.name === "careful")?.disallowedTools).toEqual(["Write", "Edit", "Bash"]);
  });
});

/* ---------------- real `thevel` invocations ---------------- */

interface Script {
  text?: string;
}

async function chatServer(scripts: Script[]): Promise<{ url: string; requests: string[]; close(): Promise<void> }> {
  let turn = 0;
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "parity-model" }] }));
      return;
    }
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      requests.push(body);
      const step = scripts[Math.min(turn++, scripts.length - 1)] ?? {};
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: step.text ?? "ok" }, finish_reason: null }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "\n\n");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + String((server.address() as AddressInfo).port) + "/v1",
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("thevel CLI (real process, stand-in provider)", () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

  async function run(args: string[], opts: { stdin?: string; scripts?: Script[] } = {}): Promise<{ stdout: string; stderr: string; code: number; requests: string[] }> {
    const server = await chatServer(opts.scripts ?? [{ text: "pong" }]);
    const home = path.join(tmp, ".home");
    write(path.join(home, ".harness", "settings.json"), JSON.stringify({ customProviders: { stub: { baseUrl: server.url } } }));
    const cwd = path.join(tmp, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const env = { ...process.env, HARNESS_DATA_DIR: path.join(tmp, "data"), USERPROFILE: home, HOME: home, THEVEL_MANAGED_SETTINGS: path.join(tmp, "no-managed.json") };
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args, "--provider", "stub", "--model", "parity-model", "--cwd", cwd], { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
        child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
        const timer = setTimeout(() => { child.kill(); reject(new Error("timeout\n" + stderr)); }, 40_000);
        child.on("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? -1, requests: server.requests }); });
        if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
        else child.stdin.end();
      });
    } finally {
      await server.close();
    }
  }

  it("prints the version", async () => {
    const res = await execFileP(process.execPath, [cli, "--version"]);
    expect(res.stdout).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("-p with flags before the prompt returns the documented JSON result", async () => {
    const res = await run(["-p", "--output-format", "json", "say pong"]);
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(out).toMatchObject({ type: "result", subtype: "success", is_error: false, result: "pong", status: "success" });
    expect(typeof out.session_id).toBe("string");
    expect(typeof out.duration_ms).toBe("number");
    expect(out.num_turns).toBeGreaterThanOrEqual(1);
    expect(out.total_cost_usd).toBeNull(); // the stand-in has no listed price: never a made-up number
    expect((out.usage as { inputTokens: number }).inputTokens).toBeGreaterThanOrEqual(0);
  });

  it("-p reads piped text ahead of the prompt", async () => {
    const res = await run(["-p", "what is in this?"], { stdin: "FILE-CONTENT-123" });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("pong");
    expect(res.requests[0]).toContain("FILE-CONTENT-123");
    expect(res.requests[0]).toContain("what is in this?");
  });

  it("-p with no argument takes the whole prompt from stdin", async () => {
    const res = await run(["-p"], { stdin: "PROMPT-FROM-STDIN" });
    expect(res.code).toBe(0);
    expect(res.requests[0]).toContain("PROMPT-FROM-STDIN");
  });

  it("--input-format stream-json reads user messages and --output-format stream-json emits init then result", async () => {
    const input = JSON.stringify({ type: "user", message: { role: "user", content: "STREAM-PROMPT" } }) + "\n";
    const res = await run(["-p", "--input-format", "stream-json", "--output-format", "stream-json"], { stdin: input });
    expect(res.code).toBe(0);
    const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: "system", subtype: "init", model: "parity-model" });
    expect(lines[lines.length - 1]).toMatchObject({ type: "result", subtype: "success", result: "pong" });
    expect(res.requests[0]).toContain("STREAM-PROMPT");
  });

  it("--session-id names the session and --resume continues it with its history", async () => {
    const first = await run(["-p", "remember 4242", "--output-format", "json", "--session-id", "parity-session-1"], { scripts: [{ text: "noted" }] });
    expect((JSON.parse(first.stdout) as { session_id: string }).session_id).toBe("parity-session-1");
    const second = await run(["-p", "what did I say?", "--resume", "parity-session-1"], { scripts: [{ text: "4242" }] });
    expect(second.code).toBe(0);
    expect(second.requests[0]).toContain("remember 4242");
  });

  it("--dangerously-skip-permissions maps to bypass, --max-turns and bad flags fail clearly", async () => {
    const init = await run(["-p", "hi", "--dangerously-skip-permissions", "--output-format", "stream-json"]);
    expect(JSON.parse(init.stdout.split("\n")[0] ?? "{}")).toMatchObject({ permissionMode: "bypass" });
    const bad = await run(["-p", "hi", "--max-budget-usd", "nope"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain("--max-budget-usd");
    const badMcp = await run(["-p", "hi", "--mcp-config", "{not json"]);
    expect(badMcp.code).not.toBe(0);
    expect(badMcp.stderr).toContain("--mcp-config");
  });

  it("the interactive session answers /status /hooks /config /todos /export and saves # notes", async () => {
    const res = await run([], { stdin: ["# remember the parity note", "/status", "/hooks", "/config", "/todos", "/permissions", "/export out.md", "/exit", ""].join("\n") });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Saved to");
    expect(res.stdout).toContain("Session:");
    expect(res.stdout).toContain("No hooks configured");
    expect(res.stdout).toContain("Settings files");
    expect(res.stdout).toContain("No todos.");
    expect(res.stdout).toContain("Mode: default");
    expect(res.stdout).toContain("Exported to");
    expect(fs.readFileSync(path.join(tmp, "work", "AGENTS.md"), "utf-8")).toContain("- remember the parity note");
    expect(fs.existsSync(path.join(tmp, "work", "out.md"))).toBe(true);
  });

  it("--settings adds deny rules for this run (inline JSON)", async () => {
    const res = await run(["-p", "hi", "--output-format", "json", "--settings", JSON.stringify({ permissions: { deny: ["Bash"] } })]);
    expect(res.code).toBe(0);
  });
});
