/**
 * Phase 2: old tool output is aged in requests, the token estimate is calibrated from what the
 * provider reports, and a model switch in the middle of a task carries a structured handoff.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo } from "@harness-studio/providers";
import type { CanonicalMessage } from "@harness-studio/shared";
import { MockProvider, type MockAdapterOptions, type MockStep } from "@harness-studio/test-support";
import { ageToolResults } from "../src/context/aging.js";
import { calibrationFrom, checkBudget, historyCharCount } from "../src/context/budget.js";
import { buildHandoff, hasWorkSoFar, renderHandoff } from "../src/context/handoff.js";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools } from "../src/tools/index.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";

const user = (text: string): CanonicalMessage => ({ id: "u" + Math.random(), role: "user", blocks: [{ kind: "text", text }] });
const call = (id: string, name: string, input: unknown): CanonicalMessage => ({ id: "a" + id, role: "assistant", blocks: [{ kind: "tool_use", toolUseId: id, toolName: name, input }] });
const result = (id: string, text: string, isError = false): CanonicalMessage => ({ id: "r" + id, role: "user", blocks: [{ kind: "tool_result", toolUseId: id, content: [{ kind: "text", text }], ...(isError ? { isError: true } : {}) }] });
const textOf = (m: CanonicalMessage) => m.blocks.flatMap((b) => (b.kind === "tool_result" ? b.content.map((c) => (c.kind === "text" ? c.text : "")) : b.kind === "text" ? [b.text] : [])).join("");

/** A long job: a prompt, then `steps` tool calls each returning a big result. */
function longJob(steps: number, size: number): CanonicalMessage[] {
  const out: CanonicalMessage[] = [user("fix the build")];
  for (let i = 0; i < steps; i++) out.push(call("t" + i, "Read", { file_path: "f" + i }), result("t" + i, ("line of output " + i + "\n").repeat(size)));
  return out;
}

describe("ageing old tool output", () => {
  it("shrinks a long job's request to a fraction, and the stored history is untouched", () => {
    const history = longJob(30, 1_500);
    const before = historyCharCount(history);
    const aged = ageToolResults(history);
    expect(historyCharCount(aged)).toBeLessThan(before * 0.2);
    expect(historyCharCount(history)).toBe(before);
  });

  it("keeps the newest steps whole and marks the older ones as trimmed", () => {
    const history = longJob(12, 1_500);
    const aged = ageToolResults(history);
    expect(textOf(aged.at(-1)!)).toBe(textOf(history.at(-1)!));
    expect(textOf(aged[2]!)).toContain("[older result trimmed");
    expect(textOf(aged[2]!).length).toBeLessThan(textOf(history[2]!).length / 5);
  });

  it("keeps every tool_use paired with its tool_result", () => {
    const aged = ageToolResults(longJob(20, 2_000));
    const uses = aged.flatMap((m) => m.blocks.filter((b) => b.kind === "tool_use").map((b) => (b as { toolUseId: string }).toolUseId));
    const results = aged.flatMap((m) => m.blocks.filter((b) => b.kind === "tool_result").map((b) => (b as { toolUseId: string }).toolUseId));
    expect(results).toEqual(uses);
  });

  it("keeps an old error longer than an old success, and never trims twice", () => {
    const history = [user("go"), call("e", "Bash", { command: "npm test" }), result("e", "boom\n".repeat(600), true), call("s", "Bash", { command: "ls" }), result("s", "ok\n".repeat(600)), ...longJob(8, 100).slice(1)];
    const aged = ageToolResults(history);
    expect(textOf(aged[2]!).length).toBeGreaterThan(textOf(aged[4]!).length);
    expect(ageToolResults(aged)).toEqual(aged);
  });

  it("leaves short results and short conversations alone", () => {
    const history = longJob(3, 10);
    expect(ageToolResults(history)).toEqual(history);
  });
});

describe("token estimate calibration", () => {
  it("scales the estimate by what the provider really counted, within limits", () => {
    expect(calibrationFrom(15_000, 10_000)).toBe(1.5);
    expect(calibrationFrom(100_000, 10_000)).toBe(2);
    expect(calibrationFrom(1_000, 10_000)).toBe(0.5);
    expect(calibrationFrom(0, 10_000)).toBeNull();
    expect(calibrationFrom(500, 100)).toBeNull();
    const history = longJob(6, 400);
    const plain = checkBudget(history, 100_000, 0.8, 1_000).estimatedTokens;
    expect(checkBudget(history, 100_000, 0.8, 1_000, 1.5).estimatedTokens).toBeGreaterThan(plain * 1.4);
  });
});

describe("task handoff", () => {
  const history: CanonicalMessage[] = [
    user("add a login page and run the tests"),
    call("w1", "Write", { file_path: "login.html", content: "<form/>" }),
    result("w1", "wrote login.html"),
    call("w2", "Write", { file_path: "locked.txt", content: "x" }),
    result("w2", "permission denied", true),
    call("b1", "Bash", { command: "npm test" }),
    result("b1", "2 failed", true),
    call("b2", "Bash", { command: "echo hi" }),
  ];

  it("says nothing was done for a task that has not started", () => {
    expect(hasWorkSoFar([user("hello")])).toBe(false);
    expect(hasWorkSoFar(history)).toBe(true);
  });

  it("is built from the real tool record: files, tests, a ledger, what is unanswered", () => {
    const h = buildHandoff({ sessionId: "s1", history, workspaceRoot: os.tmpdir(), reason: "quota", todos: [{ id: "1", content: "login page", status: "completed", priority: "high", seq: 0 }, { id: "2", content: "make tests pass", status: "pending", priority: "high", seq: 1 }] });
    expect(h.objective).toBe("add a login page and run the tests");
    expect(h.modifiedFiles.map((f) => f.path + ":" + f.status)).toEqual(["login.html:written", "locked.txt:failed"]);
    expect(h.tests).toEqual([{ command: "npm test", result: "failed", toolCallId: "b1" }]);
    expect(h.toolLedger.map((l) => l.tool + ":" + l.completed)).toEqual(["Write:true", "Write:true", "Bash:true", "Bash:false"]);
    expect(h.completedSideEffects).toEqual(["Write login.html"]);
    expect(h.plan.completed).toEqual(["login page"]);
    expect(h.nextActions).toEqual(["make tests pass"]);
    expect(h.knownIssues.join(" ")).toMatch(/no result recorded \(Bash\)/);
    expect(h.knownIssues.join(" ")).toMatch(/Failing: npm test/);
    expect(h.knownIssues.join(" ")).toMatch(/Shell commands/);
  });

  it("is rendered as an explicit continue-from-here note", () => {
    const text = renderHandoff(buildHandoff({ sessionId: "s1", history, workspaceRoot: os.tmpdir(), reason: "quota" }));
    expect(text).toContain("You are continuing an existing task");
    expect(text).toContain("Do not repeat completed work");
    expect(text).toContain("login.html (written)");
    expect(text).toContain("Already done, so do not run it again: Write login.html");
  });

  it("holds no secret from the environment", () => {
    process.env.PHASE2_TEST_API_KEY = "sk-secret-value-1234567890";
    const text = JSON.stringify(buildHandoff({ sessionId: "s1", history, workspaceRoot: os.tmpdir(), reason: "quota" }));
    expect(text).not.toContain("sk-secret-value");
    delete process.env.PHASE2_TEST_API_KEY;
  });
});

describe("a model switch in the middle of a task", () => {
  let tmp = "";
  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-handoff-"));
  });
  afterEach(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });
  const MODEL: ModelInfo = { provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4_096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" };

  it("the second model is told what the first did, and does not redo it", async () => {
    const first: MockStep[][] = [
      [{ type: "tool", name: "Write", input: { file_path: path.join(tmp, "a.txt"), content: "one" } }, { type: "finish", reason: "tool_use" }],
      [{ type: "error", detail: "429 Too Many Requests", kind: "rate_limit" }],
    ];
    const second: MockStep[][] = [[{ type: "text", chunks: ["Continuing: a.txt is already written."] }, { type: "finish", reason: "stop" }]];
    const a = new MockProvider({ scripts: first } as MockAdapterOptions);
    const b = new MockProvider({ scripts: second } as MockAdapterOptions);
    const events: string[] = [];
    const loop = new AgentLoop({
      provider: a,
      auth: { getSecret: async () => null },
      model: MODEL,
      tools: createBuiltinTools(),
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      workspaceRoot: tmp,
      onEvent: (e) => events.push(e.type),
      onModelLimit: async () => ({ provider: b, model: MODEL, auth: { getSecret: async () => null } }),
    });
    const res = await loop.run("create a.txt then finish the job");
    expect(res.stopReason).toBe("stop");
    expect(events).toContain("model.switched");
    expect(await fsp.readFile(path.join(tmp, "a.txt"), "utf8")).toBe("one");
    // The first model's tool call ran once; the second model never ran it again.
    expect(a.requests.length).toBe(2);
    const seen = b.requests[0]!.messages.map(textOf).join("\n");
    expect(seen).toContain("You are continuing an existing task");
    expect(seen).toContain("a.txt (written)");
    expect(seen).toContain("Do not repeat completed work");
    // The history still pairs every call with its result.
    const count = (kind: string) => res.history.reduce((n, m) => n + m.blocks.filter((x) => x.kind === kind).length, 0);
    expect(count("tool_result")).toBe(count("tool_use"));
    expect(count("tool_use")).toBe(1);
  });

  it("a switch before any work needs no handoff", async () => {
    const a = new MockProvider({ scripts: [[{ type: "error", detail: "429 Too Many Requests", kind: "rate_limit" }]] } as MockAdapterOptions);
    const b = new MockProvider({ scripts: [[{ type: "text", chunks: ["hi"] }, { type: "finish", reason: "stop" }]] } as MockAdapterOptions);
    const loop = new AgentLoop({ provider: a, auth: { getSecret: async () => null }, model: MODEL, tools: createBuiltinTools(), systemPrompt: DEFAULT_SYSTEM_PROMPT, workspaceRoot: tmp, onModelLimit: async () => ({ provider: b, model: MODEL, auth: { getSecret: async () => null } }) });
    await loop.run("hello");
    expect(b.requests[0]!.messages.map(textOf).join("\n")).not.toContain("You are continuing");
  });
});
