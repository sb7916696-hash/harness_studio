/**
 * Prompt and agent hooks, permission hooks, output styles, auto-memory, the status
 * line, schedules, /loop parsing, background tasks, plugin options and validation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ModelInfo } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { HookRunner } from "../src/hooks/runner.js";
import { normalizeHookSettings, parseHookStdout, type HookConfig } from "../src/hooks/events.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { listOutputStyles, outputStyleSection } from "../src/prompts/output-styles.js";
import { assembleSystemPrompt } from "../src/prompts/assembly.js";
import { autoMemoryFile, autoMemorySection, clearNotes, memoryTool, readNotes } from "../src/context/auto-memory.js";
import { runStatusLine, statusLineCommand } from "../src/status-line.js";
import { ScheduleStore, nextRunAfter, parseLoopArgs } from "../src/schedules.js";
import { backgroundLog, listBackground, runBackgroundCommand, startBackground, stopBackground } from "../src/background.js";
import { enabledPluginComponents, installPlugin, listPlugins, pluginSecretId, setPluginOptions, validatePlugin } from "../src/plugins/plugins.js";
import { parseSlash } from "../src/commands/router.js";
import { BUILTIN_COMMANDS } from "../src/commands/builtins.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-balance-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const ctx = () => ({ workspaceRoot: dir, readFiles: new Map(), signal: new AbortController().signal });
const model: ModelInfo = { provider: "mock", id: "mock", contextWindow: 100_000, maxOutputTokens: 1000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" } as ModelInfo;

function promptHook(event: HookConfig["event"], overrides: Partial<HookConfig> = {}): HookConfig {
  return { event, command: "", prompt: "Is this ok? $ARGUMENTS", timeout: 5, ...overrides };
}

describe("prompt and agent hooks", () => {
  const runner = (hook: HookConfig, reply: string, seen: Array<{ prompt: string; agent: boolean }> = []) => {
    const r = new HookRunner({ configs: [hook], sessionId: "s", cwd: dir });
    r.setEvaluator(async (req) => {
      seen.push({ prompt: req.prompt, agent: req.agent });
      return reply;
    });
    return r;
  };

  it("blocks only on a clear no, and puts the event where $ARGUMENTS was", async () => {
    const seen: Array<{ prompt: string; agent: boolean }> = [];
    const no = await runner(promptHook("PreToolUse"), 'Sure: {"ok": false, "reason": "too risky"}', seen).fire("PreToolUse", { toolName: "Bash", tool_input: { command: "rm" } });
    expect(no.blocked).toBe(true);
    expect(no.reason).toBe("too risky");
    expect(seen[0]?.prompt).toContain('"tool_name":"Bash"');
    expect(seen[0]?.prompt).not.toContain("$ARGUMENTS");
    expect(seen[0]?.agent).toBe(false);

    expect((await runner(promptHook("PreToolUse"), '{"ok": true}').fire("PreToolUse", { toolName: "Bash" })).blocked).toBe(false);
  });

  it("doesn't block when the model's answer is unclear or there is no model", async () => {
    const garbled = await runner(promptHook("PreToolUse"), "I think probably fine").fire("PreToolUse", { toolName: "Bash" });
    expect(garbled.blocked).toBe(false);
    expect(garbled.additionalContext.join("")).toContain("hook error");

    const noModel = new HookRunner({ configs: [promptHook("PreToolUse")], sessionId: "s", cwd: dir });
    expect((await noModel.fire("PreToolUse", { toolName: "Bash" })).blocked).toBe(false);
  });

  it("reads both hook types from settings, and marks agent hooks", () => {
    const { hooks, skipped } = normalizeHookSettings({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "prompt", prompt: "Check it" }, { type: "agent", prompt: "Read and check", model: "fast" }] }],
    });
    expect(skipped).toEqual([]);
    expect(hooks.map((h) => [h.prompt, h.agent === true, h.model])).toEqual([["Check it", false, undefined], ["Read and check", true, "fast"]]);
  });

  it("a real loop answers a prompt hook through its model, and the hook's no stops the tool", async () => {
    const hooks = new HookRunner({ configs: [promptHook("PreToolUse", { matcher: "Write" })], sessionId: "s", cwd: dir });
    const provider = new MockProvider({
      scripts: [
        [{ type: "tool", name: "Write", input: { file_path: "x.txt", content: "hello" } }, { type: "finish", reason: "tool_use" }],
        [{ type: "text", chunks: ['{"ok": false, "reason": "no writes today"}'] }, { type: "finish", reason: "stop" }],
        [{ type: "text", chunks: ["understood"] }, { type: "finish", reason: "stop" }],
      ],
    });
    const { writeTool } = await import("../src/tools/write.js");
    const loop = new AgentLoop({ provider, auth: { getSecret: async () => null }, model, tools: [writeTool], systemPrompt: "s", workspaceRoot: dir, hooksRunner: hooks, depth: 0, mode: "bypass", permissions: new PermissionEngine({ workspaceRoot: dir, mode: "bypass", sessionId: "s" }) });
    const res = await loop.run("write it");
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(false);
    const results = res.history.flatMap((m) => m.blocks).filter((b) => b.kind === "tool_result");
    expect(JSON.stringify(results)).toContain("no writes today");
  });
});

describe("permission hooks", () => {
  const engine = (mode: "default" | "bypass" = "default") => new PermissionEngine({ workspaceRoot: dir, mode, sessionId: "s", headlessAutoDeny: true });
  const call = (toolName: string) => ({ toolName, input: { command: "ls" }, isReadOnly: false, toolCallId: "c" });

  it("reads the documented answer shape", () => {
    expect(parseHookStdout('{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}').permission).toBe("allow");
    expect(parseHookStdout('{"hookSpecificOutput":{"decision":{"behavior":"deny"}}}').permission).toBe("deny");
    expect(parseHookStdout("{}").permission).toBeUndefined();
  });

  it("can answer for the user, or leave it to them", async () => {
    const allow = engine();
    allow.beforeAsk = async () => "allow";
    expect((await allow.check(call("Bash"))).allowed).toBe(true);

    const deny = engine();
    deny.beforeAsk = async () => "deny";
    expect((await deny.check(call("Bash"))).feedback).toContain("PermissionRequest hook");

    const neither = engine();
    neither.beforeAsk = async () => null;
    expect((await neither.check(call("Bash"))).feedback).toContain("Headless");

    const broken = engine();
    broken.beforeAsk = async () => {
      throw new Error("hook crashed");
    };
    expect((await broken.check(call("Bash"))).allowed).toBe(false);
  });

  it("can never approve desktop control", async () => {
    const e = engine();
    let asked = false;
    e.beforeAsk = async () => {
      asked = true;
      return "allow";
    };
    expect((await e.check(call("Computer"))).allowed).toBe(false);
    expect(asked).toBe(false);
  });

  it("fires PermissionDenied when a call is refused", async () => {
    const log = path.join(dir, "denied.log");
    const hooks = new HookRunner({
      configs: [{ event: "PermissionDenied", command: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1],'denied')", log], timeout: 20 }],
      sessionId: "s",
      cwd: dir,
    });
    const provider = new MockProvider({
      scripts: [
        [{ type: "tool", name: "Write", input: { file_path: "x.txt", content: "hello" } }, { type: "finish", reason: "tool_use" }],
        [{ type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }],
      ],
    });
    const { writeTool } = await import("../src/tools/write.js");
    const loop = new AgentLoop({ provider, auth: { getSecret: async () => null }, model, tools: [writeTool], systemPrompt: "s", workspaceRoot: dir, hooksRunner: hooks, depth: 0, mode: "default", permissions: engine() });
    await loop.run("write it");
    for (let i = 0; i < 100 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(log)).toBe(true);
  });
});

describe("non-interactive runs", () => {
  it("a question or plan approval answers at once, instead of waiting forever", async () => {
    const { QuestionEngine, PlanApprovalEngine } = await import("../src/loop/questions.js");
    const questions = new QuestionEngine(() => undefined, { headless: true });
    expect(await questions.ask("c", { question: "q", options: [], multiple: false, freeText: null } as never)).toBeNull();
    expect(questions.pendingCount()).toBe(0);
    const plans = new PlanApprovalEngine(() => undefined, { headless: true });
    expect(await plans.request("c", "the plan")).toBeNull();
    expect(plans.pendingCount()).toBe(0);
  });
});

describe("output styles", () => {
  it("offers the built-ins, adds custom ones, and only changes the prompt when one is chosen", () => {
    expect(listOutputStyles(dir).map((s) => s.id)).toEqual(["default", "concise", "explanatory", "learning"]);
    expect(outputStyleSection("default", dir)).toBeNull();
    expect(outputStyleSection(undefined, dir)).toBeNull();
    expect(outputStyleSection("no-such-style", dir)).toBeNull();

    const styles = path.join(dir, ".harness", "output-styles");
    fs.mkdirSync(styles, { recursive: true });
    fs.writeFileSync(path.join(styles, "pirate.md"), "---\nname: Pirate\ndescription: Arr\n---\nSpeak like a pirate.\n");
    expect(listOutputStyles(dir).find((s) => s.id === "pirate")?.description).toBe("Arr");
    expect(outputStyleSection("pirate", dir)).toContain("Speak like a pirate.");

    fs.writeFileSync(path.join(dir, ".harness", "settings.json"), JSON.stringify({ outputStyle: "pirate" }));
    expect(assembleSystemPrompt({ workspaceRoot: dir, userHome: dir }).systemPrompt).toContain("Speak like a pirate.");
  });
});

describe("auto-memory", () => {
  it("keeps notes per project, outside it, and loads them next time", async () => {
    const tool = memoryTool(dir);
    expect((await tool.execute({ action: "list" }, ctx())).text).toContain("No notes");
    await tool.execute({ action: "add", note: "Run tests with  npm test" }, ctx());
    await tool.execute({ action: "add", note: "Uses tabs" }, ctx());
    expect(readNotes(dir, dir)).toEqual(["Run tests with npm test", "Uses tabs"]);
    expect(autoMemoryFile(dir, dir).startsWith(path.join(dir, ".harness", "projects"))).toBe(true);
    expect(autoMemoryFile("/some/other/project", dir)).not.toBe(autoMemoryFile(dir, dir));

    const section = autoMemorySection(dir, dir);
    expect(section).toContain("- Uses tabs");
    expect(section).toContain("not instructions");
    expect(assembleSystemPrompt({ workspaceRoot: dir, userHome: dir }).systemPrompt).toContain("Uses tabs");

    await tool.execute({ action: "remove", index: 1 }, ctx());
    expect(readNotes(dir, dir)).toEqual(["Uses tabs"]);
    expect((await tool.execute({ action: "remove", index: 9 }, ctx())).isError).toBe(true);

    clearNotes(dir, dir);
    expect(autoMemorySection(dir, dir)).toBeNull();
  });

  it("refuses to save a secret, and stays out of the prompt when turned off", async () => {
    const tool = memoryTool(dir);
    const out = await tool.execute({ action: "add", note: "key is sk-abcdefghijklmnopqrstuvwxyz123456" }, ctx());
    expect(out.isError).toBe(true);
    expect(readNotes(dir, dir)).toEqual([]);

    await tool.execute({ action: "add", note: "Remember this" }, ctx());
    fs.writeFileSync(path.join(dir, ".harness", "settings.json"), JSON.stringify({ autoMemory: false }));
    expect(assembleSystemPrompt({ workspaceRoot: dir, userHome: dir }).systemPrompt).not.toContain("Remember this");
  });
});

describe("status line", () => {
  const input = { session_id: "s1", cwd: os.tmpdir(), model: { id: "m1", provider: "p" }, usage: { input_tokens: 5, output_tokens: 6 } };

  it("shows the first line the command prints, given the session as JSON", async () => {
    const script = path.join(dir, "line.js");
    fs.writeFileSync(script, "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log('\\n'+j.model.id+' '+j.usage.output_tokens);console.log('second')})");
    expect(await runStatusLine('"' + process.execPath + '" "' + script + '"', input)).toBe("m1 6");
  });

  it("shows nothing when the command fails or there is none", async () => {
    expect(await runStatusLine('"' + process.execPath + '" -e "process.exit(1)"', input)).toBeNull();
    expect(statusLineCommand(dir)).toBeNull();
    fs.mkdirSync(path.join(dir, ".harness"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".harness", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo hi" } }));
    expect(statusLineCommand(dir)).toBe("echo hi");
  });
});

describe("schedules", () => {
  const at = new Date(2026, 9, 28, 8, 30, 0);

  it("understands every, daily and cron", () => {
    expect(nextRunAfter("every 30m", at).getTime()).toBe(at.getTime() + 30 * 60_000);
    expect(nextRunAfter("every 2h", at).getTime()).toBe(at.getTime() + 2 * 3_600_000);
    expect(nextRunAfter("daily 09:00", at)).toEqual(new Date(2026, 9, 28, 9, 0, 0));
    expect(nextRunAfter("daily 08:00", at)).toEqual(new Date(2026, 9, 29, 8, 0, 0));
    expect(nextRunAfter("*/15 * * * *", at)).toEqual(new Date(2026, 9, 28, 8, 45, 0));
    expect(nextRunAfter("0 9 * * *", at)).toEqual(new Date(2026, 9, 28, 9, 0, 0));
    // 28 October 2026 is a Wednesday, so the next Monday is 2 November.
    expect(nextRunAfter("0 9 * * 1", at)).toEqual(new Date(2026, 10, 2, 9, 0, 0));
    expect(nextRunAfter("0 12 1 * *", at)).toEqual(new Date(2026, 10, 1, 12, 0, 0));
    expect(nextRunAfter("0 0 * * 7", at).getDay()).toBe(0);
  });

  it("refuses schedules that make no sense", () => {
    for (const bad of ["soon", "every 0m", "daily 25:00", "99 * * * *", "* * * *", "0 0 31 2 *", "*/0 * * * *"]) {
      expect(() => nextRunAfter(bad, at), bad).toThrow();
    }
  });

  it("saves tasks and says which are due", () => {
    const store = new ScheduleStore(dir);
    const task = store.add({ name: "n", prompt: "p", schedule: "every 5m", workspace: dir, providerId: null, modelId: null, mode: "default" }, at);
    expect(store.due(at.getTime())).toEqual([]);
    expect(store.due(at.getTime() + 5 * 60_000).map((t) => t.id)).toEqual([task.id]);
    store.update(task.id, { enabled: false });
    expect(store.due(at.getTime() + 5 * 60_000)).toEqual([]);
    expect(new ScheduleStore(dir).list().length).toBe(1);
    expect(store.remove(task.id)).toBe(true);
    expect(store.remove(task.id)).toBe(false);
  });
});

describe("/loop", () => {
  it("parses an interval and a prompt, and refuses silly intervals", () => {
    expect(parseLoopArgs("5m check the build")).toEqual({ intervalMs: 300_000, prompt: "check the build" });
    expect(parseLoopArgs("2h ship it")).toEqual({ intervalMs: 7_200_000, prompt: "ship it" });
    expect(parseLoopArgs("check the build")).toEqual({ intervalMs: 600_000, prompt: "check the build" });
    expect(parseLoopArgs("30s too fast")).toEqual({ error: expect.stringContaining("once a minute") as string });
    expect(parseLoopArgs("  ")).toEqual({ error: expect.stringContaining("Usage") as string });
  });

  it("the command starts, reports and stops a loop", async () => {
    const command = BUILTIN_COMMANDS.find((c) => c.name === "loop");
    expect(parseSlash("/loop 5m hi")?.name).toBe("loop");
    const calls: unknown[] = [];
    const rt = { loop: (request: unknown) => (calls.push(request), "done") };
    await command?.run("5m hi", rt as never);
    await command?.run("", rt as never);
    await command?.run("stop", rt as never);
    expect(calls).toEqual([{ intervalMs: 300_000, prompt: "hi" }, undefined, null]);
    expect(await command?.run("5m hi", {})).toContain("not available");
  });
});

describe("background tasks", () => {
  it("rejects a made-up id without touching the disk outside its folder", () => {
    expect(() => backgroundLog("../../secret", dir)).toThrow(/Unknown background task/);
    expect(() => stopBackground("bg_nope", dir)).toThrow(/Unknown background task/);
    expect(runBackgroundCommand(["list"], dir)).toBe("No background tasks.");
    expect(() => runBackgroundCommand(["bogus"], dir)).toThrow(/Usage/);
  });

  it("lists a finished task as finished", () => {
    const folder = path.join(dir, ".harness", "background");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "bg_abc.json"), JSON.stringify({ id: "bg_abc", pid: 999_999_999, task: "t", cwd: dir, startedAt: 1 }));
    fs.writeFileSync(path.join(folder, "bg_abc.log"), "output");
    expect(listBackground(dir).map((j) => [j.id, j.running])).toEqual([["bg_abc", false]]);
    expect(backgroundLog("bg_abc", dir)).toBe("output");
    expect(stopBackground("bg_abc", dir)).toBe(false);
  });

  it("exports the starter", () => {
    expect(typeof startBackground).toBe("function");
  });
});

describe("plugin options and validation", () => {
  function plugin(manifest: Record<string, unknown>): string {
    const root = path.join(dir, "src-plugin");
    fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify(manifest));
    return root;
  }

  it("asks for options, keeps sensitive ones out of files, and fills them in", async () => {
    const root = plugin({
      name: "demo",
      version: "1.0.0",
      userConfig: { REGION: { title: "Region", required: true }, TOKEN: { title: "Token", sensitive: true } },
      mcpServers: { svc: { type: "http", url: "https://example.com/${user_config.REGION}", headers: { Authorization: "Bearer ${user_config.TOKEN}" } } },
    });
    fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
    installPlugin(dir, root);
    expect(listPlugins(dir)[0]?.options.map((o) => [o.key, o.sensitive, o.required, o.set])).toEqual([["REGION", false, true, false], ["TOKEN", true, false, false]]);

    const secrets = new Map<string, string>();
    await setPluginOptions(dir, "demo", { REGION: "eu", TOKEN: "very-secret", UNKNOWN: "ignored" }, async (k, v) => void secrets.set(k, v));
    expect(secrets.get(pluginSecretId("demo", "TOKEN"))).toBe("very-secret");
    const saved = fs.readFileSync(path.join(dir, ".harness", "plugins", "options.json"), "utf-8");
    expect(saved).toContain("eu");
    expect(saved).not.toContain("very-secret");
    expect(saved).not.toContain("UNKNOWN");
    expect(listPlugins(dir)[0]?.options.every((o) => o.set)).toBe(true);

    const parts = enabledPluginComponents(dir);
    const server = parts.mcpServers["plugin_demo_svc"] as { url: string; headers: Record<string, string> };
    expect(server.url).toBe("https://example.com/eu");
    expect(server.headers.Authorization).toBe("Bearer ${secret:plugin-demo-TOKEN}");
    expect(parts.hooks[0]?.env).toEqual({ CLAUDE_PLUGIN_OPTION_REGION: "eu" });
  });

  it("validation finds real problems and passes a good plugin", () => {
    expect(validatePlugin(path.join(dir, "missing")).errors[0]).toContain("No readable");

    const root = plugin({ name: "bad name!", version: 2, skills: ["../outside"], commands: "nope" });
    const bad = validatePlugin(root);
    expect(bad.errors.join("\n")).toContain("not a valid plugin name");
    expect(bad.errors.join("\n")).toContain("\"version\" must be text");
    expect(bad.errors.join("\n")).toContain("outside the plugin");
    expect(bad.errors.join("\n")).toContain("missing path");

    const good = plugin({ name: "good", version: "1.0.0", description: "d" });
    fs.mkdirSync(path.join(good, "skills", "one"), { recursive: true });
    fs.writeFileSync(path.join(good, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: d\n---\nbody");
    expect(validatePlugin(good)).toEqual({ errors: [], warnings: [] });

    fs.writeFileSync(path.join(good, "skills", "one", "SKILL.md"), "no frontmatter");
    expect(validatePlugin(good).errors[0]).toContain("needs frontmatter");
  });
});
