import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ModelInfo } from "@harness-studio/providers";
import { MockProvider, type MockStep, type MockAdapterOptions } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools } from "../src/tools/index.js";
import type { BuiltinTool } from "../src/tools/registry.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";
import type { HarnessRuntimeEvent } from "../src/loop/runtime-events.js";

let tmp = "";
let tools: BuiltinTool[];

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-loop-"));
  tools = createBuiltinTools();
});
afterEach(async () => {
  // bash tools may hold the tmp cwd briefly after tree kills; retry rm
  for (let i = 0; i < 3; i++) {
    try {
      await fsp.rm(tmp, { recursive: true, force: true });
      break;
    } catch (e) {
      if (i === 2) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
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

function makeLoop(turnScripts: MockStep[][], opts: Partial<ConstructorParameters<typeof AgentLoop>[0]> = {}) {
  const provider = new MockProvider({ scripts: turnScripts } as MockAdapterOptions);
  const events: HarnessRuntimeEvent[] = [];
  const loop = new AgentLoop({
    provider,
    auth: { getSecret: async () => null },
    model: MODEL,
    tools,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    workspaceRoot: tmp,
    onEvent: (e) => events.push(e),
    ...opts,
  });
  return { loop, provider, events };
}

describe("AgentLoop", () => {
  it("text-only script stops with 'stop'", async () => {
    const script: MockStep[] = [
      { type: "text", chunks: ["All done."] },
      { type: "usage", inputTokens: 7, outputTokens: 4 },
      { type: "finish", reason: "stop" },
    ];
    const { loop, events } = makeLoop([script]);
    const res = await loop.run("hello");
    expect(res.stopReason).toBe("stop");
    expect(res.usage).toEqual({ inputTokens: 7, outputTokens: 4 });
    expect(events.some((e) => e.type === "message.delta" && e.text === "All done.")).toBe(true);
    const last = res.history[res.history.length - 1];
    expect(last.role).toBe("assistant");
    expect(last.blocks.every((b) => b.kind === "text")).toBe(true);
  });

  it("executes tool batches: concurrent reads then sequential mutating calls", async () => {
    await fsp.writeFile(path.join(tmp, "readme.md"), "seed", "utf-8");
    const steps: MockStep[] = [
      { type: "tool", name: "Read", input: { file_path: "readme.md" } },
      { type: "tool", name: "Read", input: { file_path: "readme.md" } },
      { type: "finish", reason: "tool_use" },
    ];
    const steps2: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "readme.md", content: "seed-updated" } },
      { type: "finish", reason: "tool_use" },
    ];
    const steps3: MockStep[] = [
      { type: "text", chunks: ["Finished."] },
      { type: "finish", reason: "stop" },
    ];
    const provider = new MockProvider({ scripts: [steps, steps2, steps3] } as MockAdapterOptions);
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null },
      model: MODEL,
      tools,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
    });
    const res = await loop.run("prep");
    expect(res.stopReason).toBe("stop");
    expect((await fsp.readFile(path.join(tmp, "readme.md"), "utf-8"))).toBe("seed-updated");
  });

  it("Edit works across turns thanks to persisted readFiles", async () => {
    await fsp.writeFile(path.join(tmp, "f.txt"), "alpha\n", "utf-8");
    const steps: MockStep[] = [
      { type: "tool", name: "Read", input: { file_path: "f.txt" } },
      { type: "finish", reason: "tool_use" },
    ];
    const steps2: MockStep[] = [
      { type: "tool", name: "Edit", input: { file_path: "f.txt", old_string: "alpha", new_string: "beta" } },
      { type: "finish", reason: "tool_use" },
    ];
    const steps3: MockStep[] = [
      { type: "text", chunks: ["ok"] },
      { type: "finish", reason: "stop" },
    ];
    const provider = new MockProvider({ scripts: [steps, steps2, steps3] } as MockAdapterOptions);
    const loop = new AgentLoop({
      provider,
      auth: { getSecret: async () => null },
      model: MODEL,
      tools,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
    });
    const res = await loop.run("change file");
    expect(res.stopReason).toBe("stop");
    expect((await fsp.readFile(path.join(tmp, "f.txt"), "utf-8"))).toContain("beta");
  });

  it("loop-guard tripped after 2 identical failures when limit=2", async () => {
    const repeat: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: process.platform === "win32" ? "exit /b 3" : "exit 3" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = makeLoop([repeat, repeat, repeat], { config: { loopGuardLimit: 2 } });
    const res = await loop.run("spin");
    expect(res.stopReason).toBe("loop_guard");
    expect(res.turns).toBe(2);
    const guard = res.history[res.history.length - 1];
    expect(guard.role).toBe("assistant");
    expect(guard.blocks.some((b) => b.kind === "text" && b.text.includes("2 times in a row"))).toBe(true);
  });

  it("maxTurns stop when the script keeps tooling", async () => {
    const repeat: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: "echo hi" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = makeLoop([repeat, repeat, repeat, repeat], { config: { maxTurns: 2 } });
    const res = await loop.run("loop forever");
    expect(res.stopReason).toBe("max_turns");
    expect(res.turns).toBe(2);
  });

  it("external abort cancels mid-turn via Bash process tree kill", async () => {
    const steps: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: process.platform === "win32" ? "ping -n 10 127.0.0.1 >nul" : "sleep 10" } },
      { type: "text", chunks: ["(never reached)"] },
      { type: "finish", reason: "stop" },
    ];
    const { loop, events } = makeLoop([steps]);
    const p = loop.run("kill me");
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === "tool_call.started")) {
          clearInterval(t);
          resolve();
        }
      }, 10);
    });
    loop.abort();
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
    const dangling = res.history.filter((m) => m.role === "assistant").flatMap((m) => m.blocks)
      .filter((b) => b.kind === "tool_use");
    for (const tu of dangling) {
      const msg = res.history.find(
        (m) => m.blocks.some((b) => b.kind === "tool_result" && b.toolUseId === (tu as { toolUseId: string }).toolUseId),
      );
      expect(msg).toBeDefined();
    }
  });

  it("loop guard feed via preToolUse hooks: deny produces isError tool_result", async () => {
    const script: MockStep[] = [
      { type: "tool", name: "Read", input: { file_path: "x.txt" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = makeLoop([script], {
      hooks: {
        preToolUse: async (call) => (call.toolName === "Read" ? "sandbox deny" : null),
      },
    });
    const res = await loop.run("ask");
    const lastToolMsg = res.history.filter((m) => m.role === "user" && m.blocks.some((b) => b.kind === "tool_result"))[0];
    const tr = lastToolMsg!.blocks.find((b) => b.kind === "tool_result" && (b as { isError?: boolean }).isError);
    expect(tr?.isError).toBe(true);
    expect((tr as { meta?: { denied_by_hook?: boolean } }).meta?.denied_by_hook).toBe(true);
  });
});
