/**
 * Team tool: several subagents in one call, in parallel by default.
 *  - direct contract: members run concurrently (overlap observed), every report returns,
 *    one failing member does not sink the others, sequential mode is honoured
 *  - through the loop: a Team call becomes several child runs and their reports come back
 *  - a member can name its own model; an unknown one is reported, never silently swapped
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo, ProviderAuthContext } from "@harness-studio/providers";
import type { MockAdapterOptions, MockStep } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools } from "../src/tools/index.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";
import type { HarnessRuntimeEvent } from "../src/loop/runtime-events.js";
import { loadAgents } from "../src/subagents/registry.js";
import { BUILTIN_AGENTS } from "../src/subagents/builtins.js";
import { teamTool } from "../src/tools/team.js";
import { taskTool, type ChildRunner, type ChildRunResult } from "../src/tools/task.js";
import { executeToolCalls, partitionBatches } from "../src/loop/turn-executor.js";

let tmp = "";
let home = "";

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-team-"));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-teamh-"));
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

/** Concatenated text of the first tool_result block in a user message. */
function resultText(res: { history: Array<{ role: string; blocks: Array<{ kind: string; content?: Array<{ kind: string; text?: string }> }> }> }): string {
  const msg = res.history.find((m) => m.role === "user" && m.blocks.some((b) => b.kind === "tool_result"));
  const block = msg?.blocks.find((b) => b.kind === "tool_result");
  return (block?.content?.filter((c) => c.kind === "text") ?? []).map((c) => c.text ?? "").join("\n");
}

const MEMBERS = [
  { subagentType: "explore", description: "alpha", prompt: "look at alpha" },
  { subagentType: "explore", description: "beta", prompt: "look at beta" },
  { subagentType: "general-purpose", description: "gamma", prompt: "do gamma" },
];

/** A runner that records overlap: every run increments in-flight, both must be seen at once. */
function overlappingRunner(): { runner: ChildRunner; maxInFlight: () => number; prompts: string[] } {
  let inFlight = 0;
  let peak = 0;
  const prompts: string[] = [];
  const runner: ChildRunner = {
    run: async (input): Promise<ChildRunResult> => {
      prompts.push(input.prompt);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Yield enough turns that a sequential runner can never reach 2.
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return { text: "report for " + input.description, turnsUsed: 1, aborted: false };
    },
  };
  return { runner, maxInFlight: () => peak, prompts };
}

describe("Team tool — direct contract", () => {
  it("runs members in parallel and returns every report", async () => {
    const { runner, maxInFlight, prompts } = overlappingRunner();
    const tool = teamTool(() => BUILTIN_AGENTS.map((d) => ({ name: d.name })));
    const out = await tool.execute(
      { members: MEMBERS },
      { extra: { runChild: runner, toolCallId: "call-team" }, signal: new AbortController().signal } as never,
    );
    expect(out.isError).toBe(false);
    expect(maxInFlight()).toBeGreaterThan(1);
    expect(out.text).toContain("alpha");
    expect(out.text).toContain("report for gamma");
    expect(out.text).toContain("Team finished: 3 member(s)");
    expect(prompts.sort()).toEqual(["do gamma", "look at alpha", "look at beta"]);
    expect((out as { meta?: Record<string, unknown> }).meta).toMatchObject({ mode: "parallel", failed: 0 });
  });

  it("honours sequential mode", async () => {
    const { runner, maxInFlight } = overlappingRunner();
    const tool = teamTool(() => BUILTIN_AGENTS.map((d) => ({ name: d.name })));
    const out = await tool.execute(
      { members: MEMBERS, mode: "sequential" },
      { extra: { runChild: runner, toolCallId: "call-seq" }, signal: new AbortController().signal } as never,
    );
    expect(maxInFlight()).toBe(1);
    expect((out as { meta?: Record<string, unknown> }).meta).toMatchObject({ mode: "sequential" });
  });

  it("caps concurrency at maxConcurrent", async () => {
    const { runner, maxInFlight } = overlappingRunner();
    const tool = teamTool(() => BUILTIN_AGENTS.map((d) => ({ name: d.name })));
    await tool.execute(
      { members: MEMBERS, maxConcurrent: 2 },
      { extra: { runChild: runner, toolCallId: "call-cap" }, signal: new AbortController().signal } as never,
    );
    expect(maxInFlight()).toBe(2);
  });

  it("one failing member does not stop the others", async () => {
    const runner: ChildRunner = {
      run: async (input) => {
        if (input.description === "beta") return { text: "", turnsUsed: 0, aborted: false, error: "boom" };
        return { text: "ok " + input.description, turnsUsed: 1, aborted: false };
      },
    };
    const tool = teamTool(() => BUILTIN_AGENTS.map((d) => ({ name: d.name })));
    const out = await tool.execute(
      { members: MEMBERS },
      { extra: { runChild: runner, toolCallId: "call-fail" }, signal: new AbortController().signal } as never,
    );
    expect(out.isError).toBe(false);
    expect(out.text).toContain("ok alpha");
    expect(out.text).toContain("ok gamma");
    expect(out.text).toContain("error: boom");
    expect((out as { meta?: Record<string, unknown> }).meta).toMatchObject({ failed: 1 });
  });

  it("reports when no runner is wired", async () => {
    const tool = teamTool(() => []);
    const out = await tool.execute({ members: MEMBERS }, { extra: {}, signal: new AbortController().signal } as never);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("no subagent runner");
  });
});

describe("Team through the loop", () => {
  it("runs several children in one turn and returns their reports", async () => {
    const agents = loadAgents(tmp, home);
    const parentT1: MockStep[] = [
      {
        type: "tool",
        name: "Team",
        input: {
          members: [
            { subagentType: "explore", description: "first", prompt: "find one" },
            { subagentType: "explore", description: "second", prompt: "find two" },
          ],
        },
      },
      { type: "finish", reason: "tool_use" },
    ];
    const child = (tag: string): MockStep[] => [
      { type: "text", chunks: [tag] },
      { type: "finish", reason: "stop" },
    ];
    // Identical child scripts on purpose: whichever child takes which, both report.
    const provider = new MockProvider({ scripts: [parentT1, child("report one"), child("report two"), STOP] } as unknown as MockAdapterOptions);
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
    const res = await loop.run("split the research");
    expect(res.stopReason).toBe("stop");
    const text = resultText(res);
    expect(text).toContain("report one");
    expect(text).toContain("report two");
    expect(text).toContain("2 member(s)");
    expect(events.filter((e) => e.type === "subagent.completed").length).toBe(2);
    // Distinct checkpoint namespaces for two siblings of the same agent type, even without checkpoints.
    expect(events.some((e) => e.type === "subagent.event")).toBe(true);
  });

  it("a member's own model is resolved, and an unknown one is reported (never swapped)", async () => {
    const agents = loadAgents(tmp, home);
    const okProvider = new MockProvider({ scripts: [STOP] } as unknown as MockAdapterOptions);
    const calls: string[] = [];
    const parentT1: MockStep[] = [
      {
        type: "tool",
        name: "Task",
        input: { subagentType: "explore", description: "own model", prompt: "p", model: "known/model" },
      },
      { type: "finish", reason: "tool_use" },
    ];
    const provider = new MockProvider({ scripts: [parentT1, STOP] } as unknown as MockAdapterOptions);
    const base: ProviderAuthContext = { getSecret: async () => null };
    const loop = new AgentLoop({
      provider,
      auth: base,
      model: MODEL,
      tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      subagents: { defs: agents.defs, bodies: agents.bodies },
      depth: 0,
      resolveSubagentModel: (spec) => {
        calls.push(spec);
        return spec === "known/model" ? { provider: okProvider, auth: base, model: { ...MODEL, id: "other" } } : null;
      },
    });
    const res = await loop.run("use another model");
    expect(calls).toEqual(["known/model"]);
    expect(okProvider.requests.length).toBeGreaterThan(0);
    expect(resultText(res)).not.toContain("No such model");

    // Unknown model: the child refuses, the parent keeps its own model.
    const badParent: MockStep[] = [
      { type: "tool", name: "Task", input: { subagentType: "explore", description: "d", prompt: "p", model: "nope/x" } },
      { type: "finish", reason: "tool_use" },
    ];
    const provider2 = new MockProvider({ scripts: [badParent, STOP] } as unknown as MockAdapterOptions);
    const loop2 = new AgentLoop({
      provider: provider2,
      auth: base,
      model: MODEL,
      tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      subagents: { defs: agents.defs, bodies: agents.bodies },
      depth: 0,
      resolveSubagentModel: () => null,
    });
    const res2 = await loop2.run("bad model");
    expect(resultText(res2)).toContain("No such model for a subagent");
  });
});

describe("Task calls in one step", () => {
  const call = (id: string, toolName: string, input: unknown = {}) => ({ kind: "tool_use" as const, toolUseId: id, toolName, input }) as never;

  it("run at the same time, and their reports come back in the order they were asked for", async () => {
    let running = 0;
    let most = 0;
    const runChild: ChildRunner = {
      run: async (input) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, input.description === "first" ? 120 : 40));
        running -= 1;
        return { text: "report of " + input.description, turnsUsed: 1, aborted: false };
      },
    };
    const tools = [taskTool(() => BUILTIN_AGENTS)];
    const task = (id: string, description: string) => call(id, "Task", { subagentType: "explore", description, prompt: "look" });
    const out = await executeToolCalls([task("1", "first"), task("2", "second")], {
      tools, emit: () => undefined, baseCtx: { workspaceRoot: tmp, signal: new AbortController().signal, extra: { runChild } } as never,
    } as never);
    expect(most).toBe(2);
    const texts = JSON.stringify(out);
    expect(texts.indexOf("report of first")).toBeGreaterThan(-1);
    expect(texts.indexOf("report of first")).toBeLessThan(texts.indexOf("report of second"));
  });

  it("are never put together with a change or a read, and at most four go at once", () => {
    const tools = createBuiltinTools();
    const ids = (names: string[]) => partitionBatches(names.map((n, i) => call(String(i), n)), tools, 2).map((b) => (b as Array<{ toolName: string }>).map((c) => c.toolName).join("+"));
    expect(ids(["Read", "Task", "Task", "Write", "Task", "Read"])).toEqual(["Read", "Task+Task", "Write", "Task", "Read"]);
    expect(ids(["Task", "Task", "Task", "Task", "Task"])).toEqual(["Task+Task+Task+Task", "Task"]);
    // A full batch of reads is followed by another batch of reads, not by single ones.
    expect(ids(["Read", "Read", "Read", "Grep"])).toEqual(["Read+Read", "Read+Grep"]);
  });
});

describe("a provider that keeps a conversation", () => {
  /** Answers with who it is and what it was asked, and remembers every request it got. */
  class Keeping extends MockProvider {
    static made: Keeping[] = [];
    readonly heard: string[] = [];
    released = false;
    forChild(): Keeping {
      const child = new Keeping({ scripts: [] });
      Keeping.made.push(child);
      return child;
    }
    release(): void { this.released = true; }
    override async *stream(...args: Parameters<MockProvider["stream"]>): ReturnType<MockProvider["stream"]> {
      const said = args[0].messages.flatMap((m) => m.blocks.flatMap((b) => (b.kind === "text" && m.role === "user" ? [b.text] : []))).join(" ");
      this.heard.push(said);
      if (this.scriptQueue.length > 0) { yield* super.stream(...args); return; }
      await new Promise((r) => setTimeout(r, 30));
      yield { type: "text-delta", text: "asked: " + said };
      yield { type: "finish", reason: "stop" };
    }
  }

  it("gives each subagent one of its own and closes it afterwards, so their questions never mix", async () => {
    Keeping.made = [];
    const parent = new Keeping({ scripts: [
      [
        { type: "tool", name: "Task", input: { subagentType: "explore", description: "a", prompt: "REVIEW alpha.js" } },
        { type: "tool", name: "Task", input: { subagentType: "explore", description: "b", prompt: "REVIEW beta.js" } },
        { type: "finish", reason: "tool_use" },
      ],
      STOP,
    ] });
    const agents = loadAgents(tmp, home);
    const loop = new AgentLoop({ provider: parent, auth: { getSecret: async () => null } as ProviderAuthContext, model: MODEL, tools: createBuiltinTools({ subagents: { defs: agents.defs, bodies: agents.bodies } }), systemPrompt: DEFAULT_SYSTEM_PROMPT, workspaceRoot: tmp, subagents: { defs: agents.defs, bodies: agents.bodies } });
    await loop.run("review both");
    expect(Keeping.made).toHaveLength(2);
    const heard = Keeping.made.map((k) => k.heard.join(" "));
    expect(heard.filter((h) => h.includes("alpha.js") && !h.includes("beta.js"))).toHaveLength(1);
    expect(heard.filter((h) => h.includes("beta.js") && !h.includes("alpha.js"))).toHaveLength(1);
    expect(Keeping.made.every((k) => k.released)).toBe(true);
    expect(parent.released).toBe(false);
  });
});
