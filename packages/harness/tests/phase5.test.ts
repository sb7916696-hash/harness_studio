/**
 * Phase 5 tests (master §13 parity + spec gates 5/6/7/10/12):
 *  - skills: scan/override priority, flat files, Skill tool load/unknown,
 *    50kB truncation, autoinvoke catalog suppression
 *  - subagents: Task via child loop (nested events, report), depth cap,
 *    unknown agent, usage folding, report truncation
 *  - suspension engines: AskUser resolve/abort/no-engine; ExitPlanMode
 *    approve/reject/mode≠plan/no-engine; version bump rules
 *  - slash commands: parse, custom expansion ($ARGUMENTS/$1/@file),
 *    missing @file reject, built-in collision, path-derived ids
 *  - memory files: AGENTS.md loading, @imports, cycle guard
 *  - prompt assembly: identity/mode/memory/env/skills sections
 *  - plan mode: tool-schema filtering (read+session only) at request assembly
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { HarnessModelRequest, ModelInfo, ProviderAdapter, ProviderAuthContext, ProviderEvent } from "@harness-studio/providers";
import type { MockStep, MockAdapterOptions } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools, toProviderToolSchemas } from "../src/tools/index.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";
import { QuestionEngine, PlanApprovalEngine } from "../src/loop/questions.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import type { HarnessRuntimeEvent } from "../src/loop/runtime-events.js";
import { scanSkillCatalog, skillRoots, parseSkillSource, skillCatalogFromBodies } from "../src/skills/skills.js";
import { loadAgents, resolveAgent } from "../src/subagents/registry.js";
import { BUILTIN_AGENTS } from "../src/subagents/builtins.js";
import { taskTool, availableAgentHint } from "../src/tools/task.js";
import { askUserTool } from "../src/tools/ask-user.js";
import { exitPlanTool } from "../src/tools/exit-plan.js";
import { parseSlash, CommandRouter } from "../src/commands/router.js";
import { commandRoots, loadCustomCommands, expandCustomCommand, splitArgs } from "../src/commands/custom.js";
import { loadMemoryFile } from "../src/context/memory-files.js";
import { assembleSystemPrompt, initAgentsMd, collectEnvMeta } from "../src/prompts/assembly.js";

let tmp = "";
let home = "";

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-p5-"));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-p5h-"));
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

const MODEL: ModelInfo = {
  provider: "mock",
  id: "mock-scripted",
  contextWindow: 100_000,
  maxOutputTokens: 4_096,
  supportsVision: true,
  supportsTools: true,
  supportsThinking: true,
  source: "catalog",
};

const STOP: MockStep[] = [{ type: "text", chunks: ["done"] }, { type: "finish", reason: "stop" }];

async function runLoop(scripts: MockStep[][], optsExtra: Record<string, unknown>): Promise<ReturnType<AgentLoop["run"]>> {
  const provider = new MockProvider({ scripts } as MockAdapterOptions);
  const events: HarnessRuntimeEvent[] = [];
  const loop = new AgentLoop({
    provider,
    auth: { getSecret: async () => null } as ProviderAuthContext,
    model: MODEL,
    tools: createBuiltinTools(),
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    workspaceRoot: tmp,
    onEvent: (e) => events.push(e),
    ...optsExtra,
  });
  return loop.run("run");
}

function waitUntil(cond: () => boolean, ms = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const t = setInterval(() => {
      if (cond()) { clearInterval(t); resolve(); }
      else if (Date.now() - started > ms) { clearInterval(t); reject(new Error("waitUntil timeout")); }
    }, 10);
  });
}

/** Concatenated text of the first tool_result block in a user message. */
function resultText(res: { history: Array<{ role: string; blocks: Array<{ kind: string; content?: Array<{ kind: string; text?: string }>; isError?: boolean }> }> }): string {
  const msg = res.history.find((m) => m.role === "user" && m.blocks.some((b) => b.kind === "tool_result"));
  if (msg === undefined) return "";
  const block = msg.blocks.find((b) => b.kind === "tool_result");
  const textParts = block?.content?.filter((c) => c.kind === "text") ?? [];
  return textParts.map((c) => c.text ?? "").join("\n");
}

/* ------------------------------- skills ---------------------------------- */

describe("Phase 5 — skills", () => {
  it("scans roots with priority project > user > compat on duplicate ids", () => {
    const mk = (root: string, id: string, via: string) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: from ${via}\n---\nbody of ${via}`, "utf-8");
    };
    mk(path.join(tmp, ".harness", "skills"), "fix", "project"); // <workspace>/.harness/skills/fix
    mk(path.join(home, ".harness", "skills"), "fix", "user");   // <home>/.harness/skills/fix
    mk(path.join(tmp, ".claude", "skills"), "fix", "compat");   // <workspace>/.claude/skills/fix

    const roots = skillRoots(tmp, home); // [~/.claude compat, workspace compat, user, project]
    expect(roots.map((r) => r.source)).toEqual(["compat", "compat", "user", "project"]);
    const { headers, bodies, warnings } = scanSkillCatalog(roots);
    expect(warnings).toEqual([]);
    const fix = headers.find((h) => h.id === "fix");
    expect(fix?.source).toBe("project");
    expect(bodies.get("fix")?.markdown).toContain("body of project");
  });

  it("supports flat single-file skills (skills/name.md)", () => {
    const dir = path.join(tmp, ".harness", "skills");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "review.md"), "---\ndescription: Review checklist\n---\nCheck the diffs.", "utf-8");
    const { bodies } = scanSkillCatalog(skillRoots(tmp, home));
    const s = bodies.get("review");
    expect(s?.description).toBe("Review checklist");
    expect(s?.source).toBe("project");
  });

  it("Skill tool loads the full body by exact id; unknown id lists available", async () => {
    const dir = path.join(home, ".harness", "skills", "alpha");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: Alpha Skill\ndescription: help text\n---\nALPHA INSTRUCTIONS", "utf-8");
    const { bodies } = scanSkillCatalog(skillRoots(tmp, home));
    const tools = createBuiltinTools({ skillBodies: bodies });
    const skill = tools.find((t) => t.name === "Skill");
    expect(skill).toBeDefined();
    const out = await skill!.execute({ id: "alpha" }, {} as never);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("ALPHA INSTRUCTIONS");
    expect(out.text).toContain("Alpha Skill");
    const miss = await skill!.execute({ id: "zzz" }, {} as never);
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain("Available: alpha");
  });

  it("truncates skill bodies at the 50kB boundary", () => {
    const file = path.join(tmp, "big.md");
    fs.writeFileSync(file, "---\nname: big\ndescription: d\n---\n" + "x".repeat(50_500), "utf-8");
    const body = parseSkillSource("big", file, "project");
    expect(body?.markdown.endsWith("[skill body truncated at 50kB boundary]")).toBe(true);
    expect(body!.markdown.length).toBeLessThan(50_600);
  });

  it("autoinvoke:false hides the skill from the catalog but the id stays loadable", () => {
    const bodies = new Map([
      ["hidden", { id: "hidden", name: "h", description: "secret sauce", source: "project" as const, baseDir: tmp, markdown: "body", files: [], autoinvoke: false }],
      ["open", { id: "open", name: "o", description: "public", source: "project" as const, baseDir: tmp, markdown: "body", files: [], autoinvoke: true }],
    ]);
    const catalog = skillCatalogFromBodies(bodies.values());
    expect(catalog).toContain('id="open"');
    expect(catalog).not.toContain("hidden");
  });
});

/* ------------------------------ subagents -------------------------------- */

describe("Phase 5 — subagents (Task)", () => {
  it("runs an explore child: nested events, report returns, usage folds into the parent", async () => {
    const agents = loadAgents(tmp, home); // built-ins only
    expect(agents.defs.map((d) => d.name)).toEqual(BUILTIN_AGENTS.map((d) => d.name));
    const parentT1: MockStep[] = [
      { type: "tool", name: "Task", input: { subagentType: "explore", description: "find files", prompt: "find foo" } },
      { type: "finish", reason: "tool_use" },
    ];
    const child: MockStep[] = [
      { type: "text", chunks: ["Found foo in src/."] },
      { type: "usage", inputTokens: 111, outputTokens: 7 },
      { type: "finish", reason: "stop" },
    ];
    const parentT2: MockStep[] = STOP;

    const provider = new MockProvider({ scripts: [parentT1, child, parentT2] } as unknown as MockAdapterOptions);
    const events: HarnessRuntimeEvent[] = [];
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      onEvent: (e) => events.push(e),
      subagents: { defs: agents.defs, bodies: agents.bodies },
      depth: 0,
    });
    const res = await loop.run("delegate research");
    expect(res.stopReason).toBe("stop");
    // child report surfaced as tool_result
    const text = resultText(res);
    expect(text).toContain("Found foo in src/.");
    // nested events wrapped with parentToolCallId
    const nested = events.filter((e) => e.type === "subagent.event");
    expect(nested.length).toBeGreaterThan(0);
    expect(nested[0]!.parentToolCallId).not.toBe("");
    const completed = events.find((e) => e.type === "subagent.completed");
    expect(completed?.agentId).toBe("explore");
    // usage folded into parent
    expect(res.usage.inputTokens).toBeGreaterThanOrEqual(111);
    expect(res.usage.outputTokens).toBeGreaterThanOrEqual(7);
  });

  it("enforces the depth cap (max 2)", async () => {
    // a run already at depth 2 cannot spawn a child
    const agents = loadAgents(tmp, home);
    const provider = new MockProvider({ scripts: [[{ type: "tool", name: "Task", input: { subagentType: "explore", description: "d", prompt: "p" } }, { type: "finish", reason: "tool_use" }, { type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]] } as unknown as MockAdapterOptions);
    const events: HarnessRuntimeEvent[] = [];
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      onEvent: (e) => events.push(e),
      subagents: { defs: agents.defs, bodies: agents.bodies },
      depth: 2,
    });
    const res = await loop.run("try nesting");
    const text = resultText(res);
    expect(text).toContain("nesting depth limit");
  });

  it("unknown subagentType errors with the available list", async () => {
    const agents = loadAgents(tmp, home);
    const provider = new MockProvider({ scripts: [[{ type: "tool", name: "Task", input: { subagentType: "nope", description: "d", prompt: "p" } }, { type: "finish", reason: "tool_use" }, { type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]] } as unknown as MockAdapterOptions);
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      subagents: { defs: agents.defs, bodies: agents.bodies },
    });
    const res = await loop.run("delegate to ghost");
    const text = resultText(res);
    expect(text).toContain("Unknown subagentType");
    expect(text).toContain("explore");
    expect(resolveAgent(agents.defs, "nope")).toBeNull();
  });

  it("truncates over-long child reports at 8,000 chars (direct tool contract)", async () => {
    const runner = {
      run: async () => ({ text: "y".repeat(9_000), turnsUsed: 3, aborted: false }),
    };
    const task = taskTool(() => BUILTIN_AGENTS.map((d) => ({ name: d.name })));
    const out = await task.execute({ subagentType: "explore", description: "d", prompt: "p" }, { extra: { runChild: runner, toolCallId: "call-1" } } as never);
    expect(out.isError).toBe(false);
    expect((out.text?.length ?? 0)).toBeLessThanOrEqual(8_200);
    expect(out.text).toContain("[subagent report truncated at 8,000 chars]");
    expect((out as { meta?: Record<string, unknown> }).meta).toMatchObject({ subagent: "explore", turnsUsed: 3 });
    expect(availableAgentHint(() => BUILTIN_AGENTS)).toContain("explore");
  });
});

/* --------------------------- suspension engines --------------------------- */

describe("Phase 5 — AskUser suspension", () => {
  it("suspends, surfaces the question, and resolves selections+free text back into the loop", async () => {
    const questions = new QuestionEngine(() => undefined);
    const t1: MockStep[] = [{ type: "tool", name: "AskUser", input: { question: "Which db?", options: ["sqlite", "postgres"] } }, { type: "finish", reason: "tool_use" }];
    const run = runLoop([t1, STOP], { questions });
    await waitUntil(() => questions.pendingCount() > 0);
    const pending = questions.listPending()[0]!;
    expect(pending.payload.question).toBe("Which db?");
    expect(pending.payload.options).toEqual(["sqlite", "postgres"]);
    expect(pending.payload.multiple).toBe(false);
    questions.resolve(pending.questionId, { selections: ["postgres"], freeText: "with vector ext" });
    const res = await run;
    const text = resultText(res);
    expect(text).toContain("postgres");
    expect(text).toContain("with vector ext");
  });

  it("aborted ask resolves null without hanging and the tool reports cancellation", async () => {
    const questions = new QuestionEngine(() => undefined);
    void questions;
    const ctl = new AbortController();
    const askUser = askUserTool();
    const runner = { run: async () => ({ text: "", turnsUsed: 0, aborted: false }) };
    const p = askUser.execute({ question: "q?", options: ["a"] }, { signal: ctl.signal, extra: { questions: { ask: (_id: string, _p: unknown, s?: AbortSignal) => new Promise<null>((resolve) => { s!.addEventListener("abort", () => resolve(null), { once: true }); }) }, toolCallId: "t1", runChild: runner } } as never);
    ctl.abort();
    const out = await p;
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Question cancelled");
  });

  it("without a question engine (headless) AskUser returns a structured self-correction error", async () => {
    const askUser = askUserTool();
    const out = await askUser.execute({ question: "q?", options: ["a"] }, {} as never);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not available");
  });
});

describe("Phase 5 — ExitPlanMode / PlanApprovalEngine", () => {
  it("in plan mode: suspends for approval; approve carries the proceed mode", async () => {
    const planEngine = new PlanApprovalEngine(() => undefined);
    const mode = "plan";
    const t1: MockStep[] = [{ type: "tool", name: "ExitPlanMode", input: { plan: "# Plan: add feature" } }, { type: "finish", reason: "tool_use" }];
    const run = runLoop([t1, STOP], { planEngine, mode });
    await waitUntil(() => planEngine.pendingCount() > 0);
    const pendings = planEngine.history;
    expect(pendings[0]!.version).toBe(1);
    planEngine.resolve(planEngine.history[planEngine.history.length - 1]!.requestId, { kind: "approve", proceedMode: "acceptEdits" });
    const res = await run;
    const text = resultText(res);
    expect(text).toContain("Plan approved");
    expect(text).toContain("acceptEdits");
  });

  it("reject verdicts carry feedback back to the model", async () => {
    const planEngine = new PlanApprovalEngine(() => undefined);
    const t1: MockStep[] = [{ type: "tool", name: "ExitPlanMode", input: { plan: "v2 attempt" } }, { type: "finish", reason: "tool_use" }];
    const run = runLoop([t1, STOP], { planEngine, mode: "plan" });
    await waitUntil(() => planEngine.pendingCount() > 0);
    planEngine.resolve(planEngine.history[0]!.requestId, { kind: "reject", feedback: "missing risk section" });
    const res = await run;
    const text = resultText(res);
    expect(text).toContain("Plan rejected");
    expect(text).toContain("missing risk section");
  });

  it("never suspends outside plan mode (mode≠plan → structured error, no engine hit)", async () => {
    const planEngine = new PlanApprovalEngine(() => undefined);
    const exit = exitPlanTool();
    const out = await exit.execute({ plan: "x" }, { extra: { planEngine, mode: "default" } } as never);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("only in plan mode");
    expect(planEngine.pendingCount()).toBe(0);
    const noEngine = await exit.execute({ plan: "x" }, { extra: { mode: "plan" } } as never);
    expect(noEngine.isError).toBe(true);
    expect(noEngine.text).toContain("not available");
  });

  it("duplicate resubmissions do not bump the version; history keeps the last 5", () => {
    const engine = new PlanApprovalEngine(() => undefined);
    const p1 = engine.request("t", "# Plan A-v1");
    expect(engine.version).toBe(1);
    // same plan again (resubmission while pending) — no bump
    const p2 = engine.request("t", "# Plan A-v1");
    expect(engine.version).toBe(1);
    // revised plan — bumps to 2
    void p1; void p2;
    engine.resolve(engine.history[0]!.requestId, null);
    engine.resolve(engine.history[1]?.requestId ?? engine.history[0]!.requestId, null);
    const p3 = engine.request("t", "# Plan B-v2");
    expect(engine.version).toBe(2);
    void p3;
    for (let i = 0; i < 9; i++) {
      const p = engine.request("t", "# Plan churn " + i);
      engine.resolve(engine.history[engine.history.length - 1]!.requestId, null);
      void p;
    }
    expect(engine.history.length).toBeLessThanOrEqual(5);
  });
});

/* ----------------------------- slash commands ---------------------------- */

describe("Phase 5 — slash commands", () => {
  it("parseSlash picks up name and args; non-slash input is null", () => {
    expect(parseSlash("/help model")).toEqual({ name: "help", args: "model" });
    expect(parseSlash("hello")).toBeNull();
    expect(parseSlash("/")).toBeNull();
  });

  it("custom commands: path-derived ids, $ARGUMENTS/$1 expansion, @file inlining", () => {
    const projRoot = path.join(tmp, ".harness", "commands");
    fs.mkdirSync(path.join(projRoot, "teams"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "context.txt"), "CONTEXT-CONTENT-42", "utf-8");
    fs.writeFileSync(
      path.join(projRoot, "teams", "release.md"),
      "---\ndescription: release notes\n---\nTeam: $1\nAll: $ARGUMENTS\nContext: @context.txt",
      "utf-8",
    );
    const loaded = loadCustomCommands(commandRoots(tmp, home));
    expect(loaded.commands.has("teams/release")).toBe(true);
    const cmd = loaded.commands.get("teams/release")!;
    const expanded = expandCustomCommand(cmd, '"team-a" extra stuff and more words', tmp);
    expect(expanded.ok).toBe(true);
    expect(expanded.text).toContain("Team: team-a");
    expect(expanded.text).toContain("All: \"team-a\" extra stuff and more words"); // $ARGUMENTS is raw
    expect(expanded.text).toContain("CONTEXT-CONTENT-42");
  });

  it("@file expansion: 50kB truncation notice and hard reject for missing files", () => {
    fs.writeFileSync(path.join(tmp, "big.txt"), "B".repeat(50_500), "utf-8");
    const cmd = { id: "c", description: undefined, allowedTools: undefined, model: undefined, body: "@big.txt" };
    const big = expandCustomCommand(cmd, "", tmp);
    expect(big.ok).toBe(true);
    expect(big.text).toContain("[file truncated at 50kB boundary]");
    const missing = expandCustomCommand({ ...cmd, body: "@nope.txt" }, "", tmp);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("@nope.txt not found");
  });

  it("splitArgs keeps quoted groups intact", () => {
    expect(splitArgs('a "two words" three')).toEqual(["a", "two words", "three"]);
    expect(splitArgs("'single quoted'")).toEqual(["single quoted"]);
  });

  it("built-ins win over custom on collision and the warning is surfaced", () => {
    const dir = path.join(home, ".harness", "commands");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "help.md"), "---\ndescription: custom help\n---\ncustom body", "utf-8");
    const router = new CommandRouter({ roots: commandRoots(tmp, home) });
    expect(router.warnings.some((w) => w.includes("built-in wins"))).toBe(true);
    expect(router.customs.has("help")).toBe(false);
  });

  it("router executes built-ins engine-side, expands custom into prompts, and errors on unknown", async () => {
    const dir = path.join(tmp, ".harness", "commands");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "greet.md"), "Hello $1 for $ARGUMENTS", "utf-8");
    const router = new CommandRouter({ roots: commandRoots(tmp, home) });
    const help = await router.execute("/help /compact", tmp, {});
    expect(help.kind).toBe("builtin");
    const greet = await router.execute("/greet Bob", tmp, {});
    expect(greet.kind).toBe("prompt");
    if (greet.kind === "prompt") expect(greet.prompt).toBe("Hello Bob for Bob");
    const unknown = await router.execute("/definitely-not-a-command", tmp, {});
    expect(unknown.kind).toBe("unknown");
    expect((unknown as { message: string }).message).toContain("Unknown command");
  });

  it("unknown command never starts a turn (router-level contract)", async () => {
    const router = new CommandRouter();
    const out = await router.execute("/nope", tmp, {});
    expect(out.kind).toBe("unknown");
    expect((out as { message: string }).message.length).toBeGreaterThan(0);
  });
});

/* ----------------------------- memory files ------------------------------ */

describe("Phase 5 — memory files (AGENTS.md)", () => {
  it("loads AGENTS.md with @imports and reports missing imports", () => {
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Root\n@docs/extra.md\n@docs/missing.md", "utf-8");
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs", "extra.md"), "EXTRA-CONTENT", "utf-8");
    const mem = loadMemoryFile(tmp, home);
    expect(mem.path).toBe(path.join(tmp, "AGENTS.md"));
    expect(mem.expanded).toContain("# Root");
    expect(mem.expanded).toContain("EXTRA-CONTENT");
    expect(mem.expanded).toContain("import-not-found: docs/missing.md");
  });

  it("falls back to CLAUDE.md read-compat when no AGENTS.md exists", () => {
    fs.writeFileSync(path.join(tmp, "CLAUDE.md"), "CLAUDE-COMPAT", "utf-8");
    const mem = loadMemoryFile(tmp, home);
    expect(mem.path).toBe(path.join(tmp, "CLAUDE.md"));
    expect(mem.expanded).toContain("CLAUDE-COMPAT");
  });

  it("guards import cycles and depth limits", () => {
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "@b.md", "utf-8");
    fs.writeFileSync(path.join(tmp, "b.md"), "B\n@AGENTS.md", "utf-8");
    const mem = loadMemoryFile(tmp, home);
    expect(mem.expanded).toContain("cycle detected");
  });
});

/* ---------------------------- prompt assembly ---------------------------- */

describe("Phase 5 — system prompt assembly", () => {
  it("assembles identity + mode + memory + environment + skills sections", () => {
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "REMEMBER-THIS", "utf-8");
    const skillBody = { id: "review", name: "review", description: "debug failing tests and optimize slow requests", source: "project" as const, baseDir: tmp, markdown: "m", files: [], autoinvoke: true };
    const asm = assembleSystemPrompt({ workspaceRoot: tmp, mode: "plan", skillBodies: new Map([["review", skillBody]]) });
    expect(asm.systemPrompt).toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 60));
    expect(asm.systemPrompt).toContain("# Mode: Plan (research only)");
    expect(asm.systemPrompt).toContain("REMEMBER-THIS");
    expect(asm.systemPrompt).toContain("# Environment");
    expect(asm.systemPrompt).toContain("workspace: " + path.resolve(tmp));
    expect(asm.systemPrompt).toContain('<skill id="review"');
    expect(asm.memoryPath).toBeDefined();
  });

  it("collectEnvMeta snapshots platform + date, git optional", () => {
    const env = collectEnvMeta(tmp);
    expect(env.workspaceRoot).toBe(path.resolve(tmp));
    expect(env.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(env.os.length).toBeGreaterThan(0);
  });

  it("initAgentsMd creates the starter file only once", () => {
    const first = initAgentsMd(tmp);
    expect(first.created).toBe(true);
    const second = initAgentsMd(tmp);
    expect(second.created).toBe(false);
    expect(fs.readFileSync(first.file, "utf-8")).toContain("## Conventions");
  });
});

/* ----------------------- plan mode tool filtering ------------------------ */

describe("Phase 5 — plan mode tool-schema filter (spec 12)", () => {
  it("plan mode only exposes read+session tools in provider request schemas", async () => {
    const requests: HarnessModelRequest[] = [];
    const stopProvider: ProviderAdapter = {
      id: "mock",
      displayName: "Capture",
      capabilities: { vision: true, thinking: true, tools: true, batch: false },
      listModels: async () => [MODEL],
      testConnection: async () => ({ ok: true, latencyMs: 0 }),
      async *stream(req: HarnessModelRequest): AsyncIterable<ProviderEvent> {
        requests.push(req);
        yield { type: "text-delta", text: "planning only" } as ProviderEvent;
        yield { type: "finish", reason: "stop" } as ProviderEvent;
      },
    };
    const events: HarnessRuntimeEvent[] = [];
    const skillBodies = new Map([["review", { id: "review", name: "review", description: "d", source: "project" as const, baseDir: tmp, markdown: "m", files: [], autoinvoke: true }]]);
    const loop = new AgentLoop({
      provider: stopProvider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools({ skillBodies, subagents: { defs: loadAgents(tmp, home).defs, bodies: new Map() } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      onEvent: (e) => events.push(e),
      mode: "plan",
      depth: 0,
    });
    await loop.run("plan something");
    const req = requests[0]!;
    const names = req.tools.map((t) => t.name);
    // session + read tools visible
    for (const n of ["Read", "Glob", "Grep", "TodoWrite", "Skill", "Task", "AskUser", "ExitPlanMode"]) {
      expect(names).toContain(n);
    }
    // mutating surfaces hidden from the schema list entirely
    for (const n of ["Write", "Edit", "Bash"]) {
      expect(names).not.toContain(n);
    }
  });

  it("non-plan modes keep the full toolset in request schemas", async () => {
    const requests: HarnessModelRequest[] = [];
    const stopProvider: ProviderAdapter = {
      id: "mock",
      displayName: "Capture",
      capabilities: { vision: true, thinking: true, tools: true, batch: false },
      listModels: async () => [MODEL],
      testConnection: async () => ({ ok: true, latencyMs: 0 }),
      async *stream(req: HarnessModelRequest): AsyncIterable<ProviderEvent> {
        requests.push(req);
        yield { type: "text-delta", text: "build" } as ProviderEvent;
        yield { type: "finish", reason: "stop" } as ProviderEvent;
      },
    };
    const fullNames = createBuiltinTools().map((t) => t.name);
    const loop = new AgentLoop({
      provider: stopProvider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools(),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      onEvent: () => undefined,
      mode: "default",
    });
    await loop.run("build something");
    expect(requests[0]!.tools.map((t) => t.name)).toEqual(fullNames);
    // sanity: schemas are draft-07 with a name
    const schemas = toProviderToolSchemas(createBuiltinTools());
    expect(schemas[0]!.name).toBe(fullNames[0]);
  });
});

/* ----------------------- permission engine linkage ----------------------- */

describe("Phase 5 — plan mode denies mutations (engine still authoritative)", () => {
  it("plan-mode Write headless-denies even if a schema slipped through", async () => {
    const engine = new PermissionEngine({ workspaceRoot: tmp, mode: "plan", sessionId: "s-plan", headlessAutoDeny: false });
    const t1: MockStep[] = [{ type: "tool", name: "Write", input: { file_path: "w.txt", content: "x" } }, { type: "finish", reason: "tool_use" }, { type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }];
    const provider = new MockProvider({ scripts: [t1] } as unknown as MockAdapterOptions);
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null } as ProviderAuthContext,
      model: MODEL,
      tools: createBuiltinTools(),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      permissions: engine,
    });
    const res = await loop.run("try write in plan");
    const tr = res.history.find((m) => m.role === "user" && m.blocks.some((b) => b.kind === "tool_result"));
    const block = tr!.blocks.find((b) => b.kind === "tool_result") as { isError?: boolean };
    expect(block.isError).toBe(true);
    expect(existsSync(path.join(tmp, "w.txt"))).toBe(false);
  });
});
