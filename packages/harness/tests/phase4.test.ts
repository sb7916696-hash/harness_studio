/**
 * Phase 4 tests (master phase 4 gate criteria):
 *  - suspended permission promises block execution and cleanly resume on
 *    approve/deny (allow_session auto-approves later identical asks)
 *  - PreToolUse hooks: exit 2 hard-blocks with stderr to the model; JSON
 *    stdout mutates tool input
 *  - PostToolUse hooks annotate results
 *  - checkpoint revert restores exact pre-turn bytes (created files deleted)
 *  - TodoWrite persists + emits todos.updated on every invocation
 *  - auto-compaction collapses history at the budget threshold
 *  - oversized tool outputs spill to the spill store with a line-range hint
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { type ModelInfo } from "@harness-studio/providers";
import { MockProvider, type MockStep, type MockAdapterOptions } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { createBuiltinTools } from "../src/tools/index.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import type { HarnessRuntimeEvent } from "../src/loop/runtime-events.js";
import { HookRunner } from "../src/hooks/runner.js";
import { SessionStore } from "../src/sessions/sqlite-store.js";
import { TurnCheckpointer } from "../src/sessions/checkpoints.js";
import { createSpillStore } from "../src/context/spill.js";

let tmp = "";
let dataDir = "";
let tools: ReturnType<typeof createBuiltinTools>;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-p4-"));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-p4d-"));
  tools = createBuiltinTools();
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.rm(dataDir, { recursive: true, force: true });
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

interface MakeLoopOpts {
  scripts: MockStep[][];
  permissions?: PermissionEngine;
  hooksRunner?: HookRunner;
  store?: SessionStore;
  sessionId?: string;
  checkpointer?: TurnCheckpointer;
  spill?: ReturnType<typeof createSpillStore>;
  model?: ModelInfo;
  history?: AgentLoop["history"];
  summarizer?: (prompt: string, region: unknown[]) => Promise<string>;
}

function setup(opts: MakeLoopOpts) {
  const provider = new MockProvider({ scripts: opts.scripts } as MockAdapterOptions);
  const events: HarnessRuntimeEvent[] = [];
  const loop = new AgentLoop({
    provider,
    auth: { getSecret: async () => null },
    model: opts.model ?? MODEL,
    tools,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    workspaceRoot: tmp,
    onEvent: (e) => events.push(e),
    permissions: opts.permissions,
    hooksRunner: opts.hooksRunner,
    store: opts.store,
    sessionId: opts.sessionId,
    checkpointer: opts.checkpointer,
    spill: opts.spill,
    history: opts.history,
    summarizer: opts.summarizer as MakeLoopOpts["summarizer"],
  });
  return { loop, events: events as HarnessRuntimeEvent[] };
}

function waitUntil(cond: () => boolean, ms = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const t = setInterval(() => {
      if (cond()) {
        clearInterval(t);
        resolve();
      } else if (Date.now() - started > ms) {
        clearInterval(t);
        reject(new Error("waitUntil timeout"));
      }
    }, 10);
  });
}

describe("Phase 4 — permissions", () => {
  it("suspends on ask, blocks the tool, and resumes cleanly on approve (allow_session auto-approves later calls)", async () => {
    const file = path.join(tmp, "w.txt");
    const engine = new PermissionEngine({
      workspaceRoot: tmp,
      mode: "default",
      sessionId: "s-ask",
      headlessAutoDeny: false,
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "w.txt", content: "one" } },
      { type: "finish", reason: "tool_use" },
    ];
    const t2: MockStep[] = [
      { type: "tool", name: "Read", input: { file_path: "w.txt" } },
      { type: "finish", reason: "tool_use" },
    ];
    const t3: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "w.txt", content: "two" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop, events } = setup({ scripts: [t1, t2, t3, STOP], permissions: engine });

    const p = loop.run("ask-then-approve");
    await waitUntil(() => engine.pendingRequests().length > 0);
    // suspended: no tool result yet, file untouched, exactly one request
    expect(existsSync(file)).toBe(false);
    expect(engine.pendingRequests().length).toBe(1);
    const req = engine.pendingRequests()[0]!;
    expect(req.toolName).toBe("Write");
    expect(events.some((e) => e.type === "permission.requested" && e.request.requestId === req.requestId)).toBe(true);

    const handled = engine.resolve({ requestId: req.requestId, decision: "allow_session" });
    expect(handled).toBe(true);
    const res = await p;
    expect(res.stopReason).toBe("stop");
    expect(fs.readFileSync(file, "utf-8")).toBe("two");
    // exactly one permission.requested for the FIRST ask; the second write auto-allowed
    const askedCount = events.filter((e) => e.type === "permission.requested").length;
    expect(askedCount).toBe(1);
  });

  it("resume on deny marks the tool_result isError and carries the feedback to the model", async () => {
    const engine = new PermissionEngine({
      workspaceRoot: tmp,
      mode: "default",
      sessionId: "s-deny",
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "w.txt", content: "nope" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], permissions: engine });
    const p = loop.run("deny-me");
    await waitUntil(() => engine.pendingRequests().length > 0);
    const req = engine.pendingRequests()[0]!;
    engine.resolve({ requestId: req.requestId, decision: "deny", feedback: "no file changes without approval" });
    const res = await p;
    expect(res.stopReason).toBe("stop");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result");
    expect(tr && "isError" in tr && tr.isError).toBe(true);
    expect(tr && "content" in tr ? JSON.stringify(tr.content) : "").toContain("no file changes without approval");
    const denied = (tr as { meta?: { denied_by_permissions?: boolean } } | null)?.meta?.denied_by_permissions;
    expect(denied).toBe(true);
  });

  it("headless auto-deny resolves asks without hanging, suggesting the allow rule", async () => {
    const engine = new PermissionEngine({
      workspaceRoot: tmp,
      mode: "default",
      sessionId: "s-headless",
      headlessAutoDeny: true,
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "w.txt", content: "x" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], permissions: engine });
    const res = await loop.run("headless");
    expect(res.stopReason).toBe("stop");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result");
    const text = tr && "content" in tr ? JSON.stringify(tr.content) : "";
    expect(text).toContain("--allow");
    expect(existsSync(path.join(tmp, "w.txt"))).toBe(false);
  });

  it("allow_project persists the rule to .harness/settings.local.json and future engines allow it", async () => {
    const settings = path.join(tmp, ".harness", "settings.local.json");
    const engine = new PermissionEngine({
      workspaceRoot: tmp,
      mode: "default",
      sessionId: "s-proj",
      settingsLocalPath: settings,
    });
    const call = { toolCallId: "c1", toolName: "Write", isReadOnly: false, input: { file_path: "p.txt", content: "y" } };
    const check = engine.check(call);
    await waitUntil(() => engine.pendingRequests()[0]?.toolCallId === "c1");
    const req = engine.pendingRequests()[0]!;
    engine.resolve({ requestId: req.requestId, decision: "allow_project" });
    const r1 = await check;
    expect(r1.allowed).toBe(true);
    expect(existsSync(settings)).toBe(true);
    expect(fs.readFileSync(settings, "utf-8")).toContain("permissions");
    // fresh engine loads the persisted allow rule (no ask)
    const engine2 = new PermissionEngine({
      workspaceRoot: tmp,
      mode: "default",
      sessionId: "s-proj2",
      settingsLocalPath: settings,
    });
    const outcome2 = engine2.evaluate({ ...call, toolCallId: "c2" });
    expect(outcome2.type).toBe("allow");
  });
});

describe("Phase 4 — hooks", () => {
  it("PreToolUse exit 2 hard-blocks Bash and feeds stderr to the model", async () => {
    const hooksRunner = new HookRunner({
      configs: [{
        event: "PreToolUse",
        matcher: "Bash",
        command: process.execPath,
        args: ["-e", "process.stderr.write('BLOCKER: no shell outs'); process.exit(2)"],
        timeout: 15,
      }],
      sessionId: "s-h1",
      cwd: tmp,
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: process.platform === "win32" ? "echo hi" : "echo hi" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], hooksRunner });
    const res = await loop.run("blocked");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result");
    expect(tr && "isError" in tr && tr.isError).toBe(true);
    const text = tr && "content" in tr ? JSON.stringify(tr.content) : "";
    expect(text).toContain("BLOCKER: no shell outs");
    expect((tr as { meta?: { denied_by_hook?: boolean } } | null)?.meta?.denied_by_hook).toBe(true);
  });

  it("PreToolUse JSON stdout mutates tool input (decision allow + updatedInput)", async () => {
    const hooksRunner = new HookRunner({
      configs: [{
        event: "PreToolUse",
        matcher: "Bash",
        command: process.execPath,
        args: ["-e", "process.stdout.write(JSON.stringify({ decision: 'allow', updatedInput: { command: 'node -p \"2+3\"' } }))"],
        timeout: 15,
      }],
      sessionId: "s-h2",
      cwd: tmp,
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: "echo WRONG" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], hooksRunner });
    const res = await loop.run("mutate");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result");
    const text = tr && "content" in tr ? JSON.stringify(tr.content) : "";
    expect(text).toContain("5");
    expect(text).not.toContain("WRONG");
  });

  it("PostToolUse hooks annotate the result with additionalContext", async () => {
    const hooksRunner = new HookRunner({
      configs: [{
        event: "PostToolUse",
        matcher: "Bash",
        command: process.execPath,
        args: ["-e", "process.stdout.write(JSON.stringify({ additionalContext: 'typecheck: clean' }))"],
        timeout: 15,
      }],
      sessionId: "s-h3",
      cwd: tmp,
    });
    const t1: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: process.platform === "win32" ? "echo hello" : "echo hello" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], hooksRunner });
    const res = await loop.run("annotate");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result") as { meta?: { hook_context?: string[] } } | undefined;
    expect(tr?.meta?.hook_context?.join("\n")).toContain("typecheck: clean");
  });
});

describe("Phase 4 — checkpoints (spec 11)", () => {
  it("revert restores exact pre-turn bytes and deletes post-snapshot creations", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "alpha", "utf-8");
    const store = new SessionStore(path.join(dataDir, "harness.db"));
    const sessionId = "ckpt-test";
    store.createSession({ id: sessionId, workspace: tmp });
    const checkpointer = new TurnCheckpointer({ store, sessionId, workspaceRoot: tmp });
    const engine = new PermissionEngine({ workspaceRoot: tmp, mode: "acceptEdits", sessionId });
    const t1: MockStep[] = [
      // Read first: Write refuses to overwrite an unread existing file (spec 1)
      { type: "tool", name: "Read", input: { file_path: "a.txt" } },
      { type: "tool", name: "Write", input: { file_path: "a.txt", content: "beta" } },
      { type: "finish", reason: "tool_use" },
    ];
    const t2: MockStep[] = [
      { type: "tool", name: "Write", input: { file_path: "b.txt", content: "gamma" } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop, events } = setup({
      scripts: [t1, t2, STOP],
      permissions: engine,
      store,
      sessionId,
      checkpointer,
    });
    const res = await loop.run("mutate both");
    expect(res.stopReason).toBe("stop");
    expect(fs.readFileSync(path.join(tmp, "a.txt"), "utf-8")).toBe("beta");
    expect(existsSync(path.join(tmp, "b.txt"))).toBe(true);
    // checkpoint events fired per mutating call
    expect(events.filter((e) => e.type === "checkpoint.created").length).toBe(2);

    // turn-1 checkpoint: a.txt snapshotted as "alpha"; b.txt did not exist yet
    const ns = store.listCheckpoints(sessionId).map((c) => c.ckpt_id);
    expect(ns).toContain("t1");
    const rr = checkpointer.revertTo("t1");
    expect(rr.restored.map((p) => path.basename(p))).toEqual(["a.txt"]);
    expect(rr.deleted.map((p) => path.basename(p))).toEqual(["b.txt"]);
    // byte-exact restore (verified sha256 inside revertTo)
    const buf = fs.readFileSync(path.join(tmp, "a.txt"));
    expect(buf.equals(Buffer.from("alpha", "utf-8"))).toBe(true);
    expect(existsSync(path.join(tmp, "b.txt"))).toBe(false);
    store.close();
  });

  it("skips files >50MB with a note instead of blocking the tool", async () => {
    const store = new SessionStore(path.join(dataDir, "h1.db"));
    const sessionId = "big";
    store.createSession({ id: sessionId, workspace: tmp });
    const checkpointer = new TurnCheckpointer({ store, sessionId, workspaceRoot: tmp });
    const big = path.join(tmp, "big.bin");
    fs.writeFileSync(big, Buffer.alloc(60 * 1024 * 1024, 1));
    const entry = checkpointer.snapshotCall(1, big);
    expect(entry?.skipped).toContain("too large");
    store.close();
  });
});

describe("Phase 4 — TodoWrite", () => {
  it("persists to SQLite and emits todos.updated on every invocation", async () => {
    const store = new SessionStore(path.join(dataDir, "t1.db"));
    const sessionId = "todos";
    store.createSession({ id: sessionId, workspace: tmp });
    const t1: MockStep[] = [
      {
        type: "tool",
        name: "TodoWrite",
        input: {
          todos: [
            { id: "a", content: "Write plan", status: "completed", priority: "high" },
            { id: "b", content: "Implement loop", status: "in_progress" },
            { id: "c", content: "Ship gate", status: "pending" },
          ],
        },
      },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop, events } = setup({ scripts: [t1, STOP], store, sessionId });
    const res = await loop.run("todos");
    expect(res.stopReason).toBe("stop");
    const rows = store.listTodos(sessionId);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(rows[1]?.status).toBe("in_progress");
    const updates = events.filter((e) => e.type === "todos.updated");
    expect(updates.length).toBe(1);
    expect((updates[0] as { items: unknown[] }).items.length).toBe(3);
    store.close();
  });

  it("warns (not fails) when more than one item is in_progress", async () => {
    const store = new SessionStore(path.join(dataDir, "t2.db"));
    const sessionId = "todos2";
    store.createSession({ id: sessionId, workspace: tmp });
    const t1: MockStep[] = [
      {
        type: "tool",
        name: "TodoWrite",
        input: {
          todos: [
            { content: "one", status: "in_progress" },
            { content: "two", status: "in_progress" },
          ],
        },
      },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], store, sessionId });
    const res = await loop.run("two in flight");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result");
    const text = tr && "content" in tr ? JSON.stringify(tr.content) : "";
    expect(text).toContain("exactly one in_progress");
    const trv = tr as { isError?: boolean } | null;
    expect(trv?.isError).not.toBe(true);
    store.close();
  });
});

describe("Phase 4 — compaction (spec 9)", () => {
  function bigMsg(id: string, text: string) {
    return { id, role: "assistant" as const, blocks: [{ kind: "text" as const, text }] };
  }
  it("auto-compacts at the budget threshold and keeps a clean history header", async () => {
    const tokens = "word ".repeat(5_000); // ~25k chars ≈ 6.2k tokens
    const seeded = [bigMsg("seed-1", tokens), bigMsg("seed-2", tokens)];
    const smallWindow: ModelInfo = { ...MODEL, contextWindow: 1000 };
    const { loop, events } = setup({
      scripts: [STOP],
      model: smallWindow,
      history: seeded,
      summarizer: async () => "SUMMARY-MARK goal restated",
    });
    const res = await loop.run("compact me");
    expect(res.stopReason).toBe("stop");
    expect(events.some((e) => e.type === "compaction.started")).toBe(true);
    const completed = events.find((e) => e.type === "compaction.completed");
    expect(completed && completed.afterTokens).toBeLessThan(completed.beforeTokens);
    const head = res.history[0]!;
    expect(head.role).toBe("user");
    const headText = head.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("\n");
    expect(headText).toContain("Context compaction summary");
    expect(headText).toContain("SUMMARY-MARK");
    // never begins on a tool_result holder (none seeded, but the invariant holds)
    expect(res.history[0]!.blocks.some((b) => b.kind === "tool_result")).toBe(false);
    expect(loop.compactedUpTo).toBe(1);
  });

  it("remains functional without a summarizer (extractive fallback)", async () => {
    const tokens = "word ".repeat(5_000);
    const seeded = [bigMsg("seed-1", tokens)];
    const smallWindow: ModelInfo = { ...MODEL, contextWindow: 1000 };
    const { loop } = setup({ scripts: [STOP], model: smallWindow, history: seeded });
    const res = await loop.run("fallback");
    expect(res.stopReason).toBe("stop");
    const headText = res.history[0]!.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("\n");
    expect(headText).toContain("## Goal");
    expect(headText).toContain("(no goal text in compacted region)");
  });
});

describe("Phase 4 — spill store (spec 9)", () => {
  it("spills oversized tool output and keeps a Read hint in the tool_result", async () => {
    const spill = createSpillStore(path.join(dataDir, "spill", "sess"));
    const bigCmd = 'node -p "Array(40000).fill(\'x\').join(\'\')"';
    const t1: MockStep[] = [
      { type: "tool", name: "Bash", input: { command: bigCmd } },
      { type: "finish", reason: "tool_use" },
    ];
    const { loop } = setup({ scripts: [t1, STOP], spill });
    const res = await loop.run("big output");
    expect(res.stopReason).toBe("stop");
    const tr = res.history.flatMap((m) => m.blocks).find((b) => b.kind === "tool_result") as
      | { content: Array<{ kind: string; text?: string }>; meta?: { spilled?: boolean; spill_path?: string } }
      | undefined;
    expect(tr?.meta?.spilled).toBe(true);
    const text = (tr?.content ?? []).map((c) => (c.kind === "text" ? c.text ?? "" : "")).join("\n");
    expect(text).toContain("SPILLED:");
    expect(text).toContain("full output saved to");
    const spillPath = tr?.meta?.spill_path;
    expect(spillPath !== undefined && existsSync(spillPath)).toBe(true);
    if (spillPath !== undefined) {
      expect(fs.readFileSync(spillPath, "utf-8").length).toBeGreaterThanOrEqual(40000);
    }
  });
});
