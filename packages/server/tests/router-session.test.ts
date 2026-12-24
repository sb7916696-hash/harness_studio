/**
 * Harness-Studio is the head: a session on "Universal Router · Auto" picks a model per prompt, the
 * model only says what to do, and Harness-Studio runs every tool itself. Stand-in models: no network.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { DirectModel } from "../src/router/index.js";
import { paramsB } from "../src/router/models.js";
import { isConversation } from "../src/router/rate.js";
import { parseReply, parseStructured } from "../src/router/cli-text.js";
import { makeTestApp, waitFor, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => {
  for (const a of apps) await a.app.close();
});

const direct = (modelId: string, label: string): DirectModel => ({ providerId: "mock", modelId, label, free: true, local: false, tools: true, contextWindow: 128_000 });
const noAgents = (app: TestApp) => {
  (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
};

async function session(app: TestApp): Promise<string> {
  const created = await app.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: app.workspace, providerId: "router", modelId: "auto", mode: "bypass" } });
  expect(created.statusCode).toBe(201);
  return created.json<{ id: string }>().id;
}

async function turn(app: TestApp, id: string, content: string) {
  expect((await app.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content } })).statusCode).toBe(202);
  return waitFor(
    async () => (await app.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<{ busy: boolean; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> }>(),
    (d) => !d.busy && d.messages.some((m) => m.role === "assistant"),
    20_000,
    "turn",
  );
}
const replyText = (d: { messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> }) =>
  d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "text").map((b) => b.text).join("");

describe("agy's forced reply shape", () => {
  it("turns structured_output into Harness-Studio tool calls", () => {
    // The shape agy 1.x printed for real with --output-format json --json-schema.
    const raw = JSON.stringify({ status: "SUCCESS", response: "Write(...)", structured_output: { text: "Writing it.", tool_calls: [{ arguments: { content: "hi", file_path: "hello.txt" }, name: "Write" }] } });
    expect(parseStructured(raw)).toEqual({ text: "Writing it.", calls: [{ name: "Write", args: { content: "hi", file_path: "hello.txt" } }] });
    expect(parseStructured("not json")).toBeNull();
  });

  it("reads the param_key / param_value form of a command too (Codex wrote it this way)", () => {
    const reply = "<tool_call>Write<param_key>file_path</param_key><param_value>probe.txt</param_value><param_key>content</param_key><param_value>ok</param_value></tool_call>";
    expect(parseReply(reply)).toEqual({ text: "", calls: [{ name: "Write", args: { file_path: "probe.txt", content: "ok" } }] });
  });
});

describe("conversation fast path", () => {
  it("knows small talk from work", () => {
    for (const t of ["hi", "Hello!", "hey there", "thanks", "good morning", "who are you?", "how are you"]) expect(isConversation(t)).toBe(true);
    for (const t of ["hi, fix the login bug", "hello world in python", "explain app.ts", "thanks, now add tests", "create a page", "hi ".repeat(20), "ok build it"]) expect(isConversation(t)).toBe(false);
  });
});

describe("model size from its name", () => {
  it("reads the total size, not the active one", () => {
    expect(paramsB("liquid/lfm-3-1.7b:free")).toBe(1.7);
    expect(paramsB("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free")).toBe(30);
    expect(paramsB("XingChen: Xing4.0 29B A4B (free)")).toBe(29);
    expect(paramsB("stealth/crouton-alpha")).toBeNull();
    expect(paramsB("gpt-4.1-mini")).toBeNull();
  });
});

describe("a session on the router: the model commands, Harness-Studio acts", () => {
  it("a direct model asks for a Write and Harness-Studio writes the file", async () => {
    const app = makeTestApp();
    apps.push(app);
    const model = app.registerProvider([
      [{ type: "tool", name: "Write", input: { file_path: "hello.js", content: "console.log('hi')\n" } }, { type: "finish", reason: "tool_use" }],
      [{ type: "text", chunks: ["Created hello.js."] }, { type: "finish", reason: "stop" }],
    ]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "Scripted")], allowPaid: () => false });
    noAgents(app);
    const id = await session(app);
    const detail = await turn(app, id, "create a file hello.js that prints hi");
    // Harness-Studio ran the tool: the file is on disk, and the model was given the result.
    expect(fs.readFileSync(path.join(app.workspace, "hello.js"), "utf8")).toBe("console.log('hi')\n");
    expect(replyText(detail)).toContain("Created hello.js.");
    expect(model.requests.length).toBe(2);
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("tool_result");
    // The model was offered Harness-Studio's tools.
    expect(model.requests[0]!.tools?.some((t) => t.name === "Write")).toBe(true);
    // Harness-Studio's own system prompt reached the model, with the part written for this prompt.
    expect(model.requests[0]!.system).toContain("You are Harness-Studio");
    // …and the task part goes with the prompt, so the system prompt stays the same between calls (caching).
    expect(model.requests[0]!.system).not.toMatch(/# This task/);
    expect(JSON.stringify(model.requests[0]!.messages)).toMatch(/# This task[^"]*Kind: new feature/);
  }, 60_000);

  it("a model that keeps stopping without doing anything is replaced, and the task goes on", async () => {
    const app = makeTestApp();
    apps.push(app);
    const broken = [{ type: "text" as const, chunks: ['<tool_call>{"name": "Bash", "arguments": {...}}</tool_call>'] }, { type: "finish" as const, reason: "stop" as const }];
    const model = app.registerProvider([
      broken, broken, broken, broken,
      [{ type: "tool", name: "Write", input: { file_path: "made.js", content: "export default 1\n" } }, { type: "finish", reason: "tool_use" }],
      [{ type: "text", chunks: ["Created made.js."] }, { type: "finish", reason: "stop" }],
    ]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "First pro"), { ...direct("mock-second", "Second"), providerId: "mock" }], allowPaid: () => false });
    noAgents(app);
    const id = await session(app);
    await turn(app, id, "create a file made.js that exports one");
    expect(fs.readFileSync(path.join(app.workspace, "made.js"), "utf8")).toBe("export default 1\n");
    // The first model gets four tries (the reply and three reminders); the other one then finishes the task.
    const asked = model.requests.map((r) => r.model);
    expect(asked).toHaveLength(6);
    expect(new Set(asked.slice(0, 4)).size).toBe(1);
    expect(asked[4]).not.toBe(asked[0]);
    expect(asked[5]).toBe(asked[4]);
  }, 60_000);

  it("a model that hits a limit hands the same step to the next model", async () => {
    const app = makeTestApp();
    apps.push(app);
    // First request: a 429. Next: an answer, from the next model in line.
    const model = app.registerProvider([
      [{ type: "error", kind: "rate_limit", detail: "429 Too Many Requests" }],
      [{ type: "text", chunks: ["answered by the next model"] }, { type: "finish", reason: "stop" }],
    ]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "First pro"), { ...direct("mock-second", "Second"), providerId: "mock" }], allowPaid: () => false });
    noAgents(app);
    const id = await session(app);
    const detail = await turn(app, id, "refactor the whole project to use dependency injection");
    expect(model.requests.length).toBe(2);
    expect(replyText(detail)).toContain("answered by the next model");
    expect(app.ctx.router.resting().map((r) => r.reason)).toEqual([expect.stringMatching(/^RATE_LIMITED: 429/)]);
    const view = (await app.app.inject({ method: "GET", url: "/api/router/cli" })).json<{ decisions: Array<{ tried: Array<{ transport: string; result: string }> }> }>();
    expect(view.decisions[0]?.tried.map((t) => t.transport + ":" + t.result)).toEqual(["direct:limit", "direct:answered"]);
  }, 60_000);

  it("a greeting takes the fast path: no agent scan, no tools sent, one recorded call", async () => {
    const app = makeTestApp();
    apps.push(app);
    const model = app.registerProvider([[{ type: "text", chunks: ["Hello! What shall we build?"] }, { type: "finish", reason: "stop" }]]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "Chat")], allowPaid: () => false });
    let scans = 0;
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => {
      scans++;
      return [];
    };
    const id = await session(app);
    const detail = await turn(app, id, "hi");
    expect(replyText(detail)).toContain("Hello!");
    expect(scans).toBe(0);
    expect(model.requests[0]?.tools ?? []).toEqual([]);
    const ledger = (await app.app.inject({ method: "GET", url: "/api/invocations?sessionId=" + id })).json<{ invocations: Array<{ success: boolean; usageSource: string; inputTokens?: number; appId?: string }> }>().invocations;
    expect(ledger.length).toBe(1);
    expect(ledger[0]).toMatchObject({ success: true, appId: "mock" });
    // A count nobody reported stays unknown, never zero.
    if (ledger[0]!.usageSource === "unknown") expect(ledger[0]!.inputTokens).toBeUndefined();
  }, 60_000);

  it("each model the router tries is its own record: the failed one and the one that answered", async () => {
    const app = makeTestApp();
    apps.push(app);
    app.registerProvider([
      [{ type: "error", kind: "rate_limit", detail: "429 Too Many Requests" }],
      [{ type: "text", chunks: ["done"] }, { type: "finish", reason: "stop" }],
    ]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "First pro"), direct("mock-second", "Second")], allowPaid: () => false });
    noAgents(app);
    const id = await session(app);
    await turn(app, id, "refactor the whole project to use dependency injection");
    const ledger = (await app.app.inject({ method: "GET", url: "/api/invocations?sessionId=" + id })).json<{ invocations: Array<{ success: boolean; errorKind?: string; modelId?: string; attempt: number }> }>().invocations;
    const inOrder = [...ledger].sort((a, b) => a.attempt - b.attempt);
    expect(inOrder.map((r) => r.success)).toEqual([false, true]);
    expect(inOrder[0]!.errorKind).toBe("RATE_LIMITED");
  }, 60_000);

  it("a model that gave out mid-task hands the next model a record of what it did", async () => {
    const app = makeTestApp();
    apps.push(app);
    const file = path.join(app.workspace, "made-by-first.txt");
    const model = app.registerProvider([
      [{ type: "tool", name: "Write", input: { file_path: file, content: "one" } }, { type: "finish", reason: "tool_use" }],
      [{ type: "error", kind: "rate_limit", detail: "429 Too Many Requests" }],
      [{ type: "text", chunks: ["picked up from the handoff"] }, { type: "finish", reason: "stop" }],
    ]);
    app.ctx.modelRouter.setSource({ direct: async () => [direct("mock-scripted", "First pro"), direct("mock-second", "Second")], allowPaid: () => false });
    noAgents(app);
    const id = await session(app);
    const detail = await turn(app, id, "refactor the whole project to use dependency injection");
    expect(replyText(detail)).toContain("picked up from the handoff");
    expect(fs.readFileSync(file, "utf8")).toBe("one");
    const sent = JSON.stringify(model.requests[2]?.messages ?? []);
    expect(sent).toContain("You are continuing an existing task");
    expect(sent).toContain("made-by-first.txt (written)");
    const saved = (await app.app.inject({ method: "GET", url: "/api/handoffs?sessionId=" + id })).json<{ handoffs: Array<{ handoff: { completedSideEffects: string[]; reason: string } }> }>().handoffs;
    expect(saved.length).toBe(1);
    expect(saved[0]!.handoff.completedSideEffects[0]).toContain("made-by-first.txt");
    expect(saved[0]!.handoff.reason).toMatch(/RATE_LIMITED/);
  }, 60_000);

  it("a CLI model in text-command mode writes a command, and Harness-Studio runs it", async () => {
    const app = makeTestApp();
    apps.push(app);
    app.ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false });
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [{ id: "antigravity-cli", name: "agy", path: "x", acp: false, ready: true }];
    const pool = app.ctx.modelPool as unknown as { hooks: Record<string, unknown> };
    pool.hooks.locate = async () => "C:/fake.exe";
    pool.hooks.version = async () => "1";
    pool.hooks.list = async (agentId: string) => (agentId === "antigravity-cli" ? [{ agentId, modelId: "gemini-3.8-flash-medium", label: "Gemini Flash", access: "login", tier: "fast", quotaGroup: "g", contextWindow: null, tools: true, reasoning: null, released: null }] : []);
    app.ctx.modelPool.setBudget({ autoVerify: false });
    await app.ctx.modelPool.refresh(["antigravity-cli"]);
    // Only an agent Harness-Studio has connected itself takes part: here, as if it had found this way.
    const way = { id: "--mode plan · <tool_call> text · prompt inline", args: ["-p", "{prompt}", "--mode", "plan"], inline: true, structured: false };
    app.ctx.connections.set({ agentId: "antigravity-cli", name: "agy", agentVersion: "1", state: "connected", transport: "CLI-HEADLESS", way, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: Date.now() });
    const prompts: string[] = [];
    app.ctx.modelRouter.setCliRunner(async function* ({ task, access }) {
      prompts.push(access + " :: " + task);
      yield { type: "text", text: prompts.length === 1 ? 'Writing it.\n<tool_call>{"name": "Write", "arguments": {"file_path": "made-by-thevel.txt", "content": "ok"}}</tool_call>' : "Done: the file is there." };
      yield { type: "exit", code: 0, stderr: "" };
    });
    const id = await session(app);
    const detail = await turn(app, id, "fix the typo in README.md");
    expect(fs.readFileSync(path.join(app.workspace, "made-by-thevel.txt"), "utf8")).toBe("ok");
    // Read-only for the agent; Harness-Studio's tools in the prompt, and the result of its Write in the next one.
    expect(prompts[0]).toMatch(/^read :: You are the brain inside Harness-Studio/);
    expect(prompts[0]).toContain("- Write(");
    expect(prompts[1]).toMatch(/RESULT \(ok\)/);
    expect(replyText(detail)).toContain("Done: the file is there.");
  }, 60_000);
});
