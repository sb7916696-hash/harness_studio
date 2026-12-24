/**
 * End to end: a finished turn leaves a record, and a brand-new session in the same folder starts
 * from it — which is the whole point of the context engine. The second "session" uses a different
 * model and an empty history, exactly like a model switch or a fresh context.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo } from "@harness-studio/providers";
import { MockProvider, type MockStep, type MockAdapterOptions } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools } from "../src/tools/index.js";
import type { BuiltinTool } from "../src/tools/registry.js";
import { assembleSystemPrompt } from "../src/prompts/assembly.js";
import { readProjectContext } from "../src/context/project-context.js";

let tmp = "";
let home = "";
let tools: BuiltinTool[];

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-ctx-ws-"));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-ctx-home-"));
  tools = createBuiltinTools();
});
afterEach(async () => {
  for (const dir of [tmp, home]) {
    for (let i = 0; i < 3; i++) {
      try {
        await fsp.rm(dir, { recursive: true, force: true });
        break;
      } catch (e) {
        if (i === 2) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
});

const model = (id: string): ModelInfo => ({
  provider: "mock",
  id,
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
  supportsVision: true,
  supportsTools: true,
  supportsThinking: false,
  source: "catalog",
});

function loopWith(script: MockStep[][], modelId: string): AgentLoop {
  const provider = new MockProvider({ scripts: script } as MockAdapterOptions);
  return new AgentLoop({
    provider,
    auth: { getSecret: async () => null },
    model: model(modelId),
    tools,
    systemPrompt: "You are Harness-Studio.",
    workspaceRoot: tmp,
    home,
    onEvent: () => undefined,
  });
}

const writePage: MockStep[] = [
  { type: "tool", name: "Write", input: { file_path: "index.html", content: "<h1>Birds</h1>" } },
  { type: "finish", reason: "tool_use" },
  { type: "text", chunks: ["Created index.html."] },
  { type: "finish", reason: "stop" },
];

describe("a turn leaves a record for the next session", () => {
  it("carries the objective and the touched file into a fresh context", async () => {
    const first = loopWith([writePage], "model-one");
    await first.run("build a small page about birds");
    expect(fs.existsSync(path.join(tmp, "index.html"))).toBe(true);

    const saved = readProjectContext(tmp, home);
    expect(saved.objective).toBe("build a small page about birds");
    expect(saved.touched).toContain("index.html");

    // A new session, a different model, no history: the prompt still knows the project.
    const prompt = assembleSystemPrompt({ workspaceRoot: tmp, userHome: home }).systemPrompt;
    expect(prompt).toContain("# Where this project stands");
    expect(prompt).toContain("build a small page about birds");
  });

  it("does not record small talk as the project's purpose", async () => {
    const first = loopWith([[{ type: "text", chunks: ["Hello! How can I help?"] }, { type: "finish", reason: "stop" }]], "model-one");
    await first.run("hi");
    const saved = readProjectContext(tmp, home);
    expect(saved.objective).toBe("");
    expect(assembleSystemPrompt({ workspaceRoot: tmp, userHome: home }).systemPrompt).not.toContain("# Where this project stands");
  });

  it("keeps the record out of the project folder", async () => {
    const first = loopWith([writePage], "model-one");
    await first.run("build a small page about birds");
    // Nothing under the workspace: the record belongs to this machine, not to the repository.
    expect(fs.existsSync(path.join(tmp, ".harness"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".harness", "projects"))).toBe(true);
  });
});
