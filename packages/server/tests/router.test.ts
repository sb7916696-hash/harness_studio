/**
 * The router: query → router → a model on this device. Stand-in agents and runners: no real
 * agent runs and no tokens are spent.
 */
import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { Router, envelopeFor, ratePrompt } from "../src/router/index.js";
import type { Chunk, RunRequest, Runner, Transport } from "../src/router/transports.js";

const user = (text: string): CanonicalMessage => ({ id: "u" + Math.random(), role: "user", blocks: [{ kind: "text", text }] });
const assistant = (text: string): CanonicalMessage => ({ id: "a" + Math.random(), role: "assistant", blocks: [{ kind: "text", text }] });
const m = (agentId: string, modelId: string, access: Listed["access"] = "free"): Listed => ({ agentId, modelId, label: modelId, access, tier: tierOf(modelId), quotaGroup: agentId + ":" + modelId, contextWindow: null, tools: true, reasoning: null, released: null });

const LISTS: Record<string, Listed[]> = {
  "antigravity-cli": [m("antigravity-cli", "gemini-3.8-flash-low", "login"), m("antigravity-cli", "claude-opus-4-6-thinking", "login")],
  opencode: [m("opencode", "opencode/steady-free"), m("opencode", "opencode/mini-free")],
  codex: [m("codex", "default", "unknown")],
};
const AGENTS: FoundCliAgent[] = [
  { id: "antigravity-cli", name: "agy", path: "x", acp: false, ready: true },
  { id: "opencode", name: "OpenCode", path: "x", acp: true, ready: true },
  { id: "codex", name: "Codex", path: "x", acp: false, ready: true },
];

type Script = (req: RunRequest, way: Transport) => Chunk[];
const answer = (text: string): Chunk[] => [{ type: "text", text }, { type: "exit", code: 0, stderr: "" }];

async function setup(script: Script = (req) => answer("done by " + req.agentId + "/" + req.model), opts: { now?: () => number } = {}) {
  const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (agentId) => LISTS[agentId] ?? [], ...(opts.now !== undefined ? { now: opts.now } : {}) });
  pool.setBudget({ autoVerify: false });
  await pool.refresh(Object.keys(LISTS));
  const calls: string[] = [];
  const runner = (way: Transport): Runner => async function* (req) {
    calls.push(way + ":" + req.agentId + "/" + req.model);
    for (const c of script(req, way)) yield c;
  };
  const router = new Router(pool, { agents: async () => AGENTS, runners: { acp: runner("acp"), headless: runner("headless"), worker: runner("worker") }, ...(opts.now !== undefined ? { now: opts.now } : {}) });
  return { pool, router, calls };
}

async function ask(router: Router, ...messages: CanonicalMessage[]) {
  const events = [];
  for await (const e of router.route(messages, "C:/work", "edit", new AbortController().signal)) events.push(e);
  return events;
}
const text = (events: Array<{ type: string; text?: string }>) => events.filter((e) => e.type === "text-delta").map((e) => e.text).join("");

describe("rating prompts", () => {
  const table: Array<[string, "easy" | "medium" | "hard"]> = [
    ["fix the typo in README.md", "easy"],
    ["what does this function do?", "easy"],
    ["rename getUser to fetchUser", "easy"],
    ["explain closures in javascript", "easy"],
    ["hi", "easy"],
    ["format the json file", "easy"],
    ["add a comment above the main loop", "easy"],
    ["summarize the changes in the last commit", "easy"],
    ["implement a function that parses CSV lines with quoted fields", "medium"],
    ["add an endpoint POST /api/users that validates the body", "medium"],
    ["write tests for the cart reducer", "medium"],
    ["create a login page component with a form", "medium"],
    ["integrate stripe checkout into the order flow", "medium"],
    ["fix the bug where the total is wrong after removing an item", "medium"],
    ["build a todo app in react", "medium"],
    ["convert this python script to typescript", "medium"],
    ["refactor the whole project to use dependency injection", "hard"],
    ["there is a race condition in the job queue when two workers start", "hard"],
    ["find the memory leak in the websocket server", "hard"],
    ["design the system architecture for a multi-tenant SaaS", "hard"],
    ["migrate the database layer from mongoose to prisma across all files", "hard"],
    ["build a production-ready e-commerce site with authentication and payments", "hard"],
    ["do a security audit of the API", "hard"],
    ["optimize the rendering performance of the dashboard", "hard"],
    ["TypeError: x is undefined\n    at run (src/a.ts:3)\n see src/a.ts src/b.ts src/c.ts", "hard"],
  ];
  for (const [prompt, level] of table) it(level + ": " + prompt.split("\n")[0], () => expect(ratePrompt(prompt).level).toBe(level));
});

describe("the router", () => {
  it("sends hard prompts to strong models and easy ones to fast ones, from any agent", async () => {
    const { router, calls } = await setup();
    await ask(router, user("refactor the whole project to use dependency injection"));
    expect(calls.at(-1)).toBe("headless:antigravity-cli/claude-opus-4-6-thinking");
    const r2 = await setup();
    await ask(r2.router, user("fix the typo in README.md"));
    expect(["headless:antigravity-cli/gemini-3.8-flash-low", "acp:opencode/opencode/mini-free"]).toContain(r2.calls.at(-1));
    const r3 = await setup();
    await ask(r3.router, user("implement a function that parses CSV lines"));
    expect(r3.calls.at(-1)).toBe("acp:opencode/opencode/steady-free");
  });

  it("spreads work over the agents instead of always using one", async () => {
    const { router, calls } = await setup();
    for (let i = 0; i < 6; i++) await ask(router, user("refactor the whole project to use dependency injection, part " + i));
    const agents = new Set(calls.map((c) => c.split(":")[1]!.split("/")[0]));
    expect(agents.size).toBeGreaterThanOrEqual(2);
    expect(calls.filter((c) => c.includes("antigravity-cli")).length).toBeLessThan(6);
  });

  it("uses an agent's best way in, and falls through to the next way when one fails to start", async () => {
    const { router, calls } = await setup((req, way) => (way === "acp" ? [{ type: "exit", code: 1, stderr: "ACP handshake failed: initialize timed out" }] : answer("headless answer from " + req.model)));
    const events = await ask(router, user("implement a function that parses CSV lines"));
    expect(calls.slice(0, 2)).toEqual(["acp:opencode/opencode/steady-free", "headless:opencode/opencode/steady-free"]);
    expect(text(events)).toBe("headless answer from opencode/steady-free");
    expect(router.decisions.at(-1)?.tried.map((t) => t.transport + ":" + t.result)).toEqual(["acp:failed", "headless:answered"]);
  });

  it("cuts off an attempt that goes silent, and the next way in takes over", async () => {
    const { router, calls } = await setup();
    router.limits = { ...router.limits, attemptMs: 5_000, idleMs: 150, idleAcpMs: 150 };
    router.setRunner("acp", async function* ({ signal }) {
      calls.push("acp:hang");
      // Says nothing until it is stopped, like an agent stuck starting a session.
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      yield { type: "exit", code: 1, stderr: "cancelled" };
    });
    const events = await ask(router, user("implement a function that parses CSV lines"));
    expect(calls.slice(0, 2)).toEqual(["acp:hang", "headless:opencode/opencode/steady-free"]);
    expect(text(events)).toBe("done by opencode/opencode/steady-free");
    expect(router.decisions.at(-1)?.tried.map((t) => t.transport + ":" + t.result)).toEqual(["acp:busy", "headless:answered"]);
    expect(router.decisions.at(-1)?.tried[0]?.detail).toMatch(/^silent for/);
  });

  it("hands the task to the next model on a limit, and rests the limited one", async () => {
    const { router, calls } = await setup((req) => (req.model === "claude-opus-4-6-thinking" ? [{ type: "exit", code: 1, stderr: "You have exceeded your usage limit." }] : answer("done by " + req.model)));
    const events = await ask(router, user("refactor the whole project to use dependency injection"));
    expect(calls[0]).toBe("headless:antigravity-cli/claude-opus-4-6-thinking");
    expect(calls).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
    expect(router.resting().map((r) => r.key)).toEqual(["antigravity-cli/claude-opus-4-6-thinking"]);
    calls.length = 0;
    await ask(router, user("find the memory leak in the websocket server"));
    expect(calls.every((c) => !c.includes("claude-opus"))).toBe(true);
  });

  it("a raw tool call or a self-denied tool is not an answer: the next model takes it", async () => {
    const { router, calls } = await setup((req) =>
      req.agentId === "codex" ? answer("<tool_call>read<param_key>filePath</param_key></tool_call>")
      : req.model === "opencode/steady-free" ? [{ type: "text", text: "Tool call was auto-denied. Add an allow-rule." }, { type: "exit", code: 1, stderr: "" }]
      : answer("real answer from " + req.model));
    const events = await ask(router, user("implement a function that parses CSV lines"));
    expect(calls[0]).toMatch(/codex|steady-free/);
    expect(text(events)).toContain("real answer from");
    const tried = router.decisions.at(-1)!.tried;
    expect(tried.filter((t) => t.result === "failed").map((t) => t.detail)).toEqual(expect.arrayContaining([expect.stringMatching(/raw tool call|denied itself a tool/)]));
    expect(tried.at(-1)?.result).toBe("answered");
  });

  it("a prompt waits for the agents to be ready at startup, and says so", async () => {
    const { router, calls } = await setup();
    let finish = () => undefined as void;
    router.setPreparation(new Promise<void>((r) => (finish = r)), () => "starting OpenCode (ACP)");
    expect(router.preparationStep()).toBe("starting OpenCode (ACP)");
    const pending = ask(router, user("fix the typo in README.md"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(0);
    finish();
    const events = await pending;
    expect(events[0]).toMatchObject({ type: "thinking-delta", text: expect.stringMatching(/Getting the agents on this device ready: starting OpenCode/) });
    expect(calls).toHaveLength(1);
    expect(router.preparationStep()).toBeNull();
  });

  it("a task that only mentions a rate limit is not a limit", async () => {
    const { router } = await setup((req) => (req.model === "claude-opus-4-6-thinking"
      ? [{ type: "exit", code: 1, stderr: "user: refactor the rate limit middleware and the quota checks across all files\n...\nerror: tool crashed" }]
      : answer("done by " + req.model)));
    await ask(router, user("refactor the rate limit middleware and the quota checks across all files"));
    const first = router.decisions.at(-1)!.tried[0]!;
    expect(first.result).toBe("failed");
    expect(router.resting()[0]?.reason).not.toMatch(/^limit/);
  });

  it("a busy model is tried once more after a short wait, before handing over", async () => {
    let calls = 0;
    const { router } = await setup((req) => {
      if (req.model !== "claude-opus-4-6-thinking") return answer("other " + req.model);
      calls++;
      return calls === 1 ? [{ type: "exit", code: 1, stderr: "503 Service Unavailable: high demand" }] : answer("opus after retry");
    });
    router.limits = { ...router.limits, retryAfterMs: 20 };
    const events = await ask(router, user("refactor the whole project to use dependency injection"));
    expect(text(events)).toBe("opus after retry");
    expect(router.decisions.at(-1)?.tried.map((t) => t.result)).toEqual(["busy", "answered"]);
    expect(router.resting()).toEqual([]);
  });

  it("says when every model is out, instead of failing silently", async () => {
    const { router } = await setup(() => [{ type: "exit", code: 1, stderr: "429 Too Many Requests" }]);
    expect((await ask(router, user("build a todo app"))).at(-1)?.type).toBe("error");
    expect((await ask(router, user("build a todo app"))).at(-1)).toMatchObject({ type: "error", error: { detail: expect.stringMatching(/resting/) } });
  });

  it("writes each reason on its own line instead of one endless line", async () => {
    const { router } = await setup(() => [{ type: "exit", code: 1, stderr: "429 Too Many Requests" }]);
    await ask(router, user("build a todo app"));
    const last = (await ask(router, user("build a todo app"))).at(-1) as { type: string; error: { detail: string } };
    const detail = last.error.detail;
    expect(last.type).toBe("error");
    expect(detail.split("\n").length).toBeGreaterThan(4);
    expect(detail).toContain("resting after a limit or failure");
    expect(detail.split("\n").some((line) => line.startsWith("• "))).toBe(true);
    expect(detail).toContain("retry after a rest ends");
    // A provider's long JSON body is cut, so each line stays readable.
    expect(detail.split("\n").every((line) => line.length <= 260)).toBe(true);
  });

  it("an agent with an open daily window is used first", async () => {
    // Midday, so a daily window really has hours left (at 23:59 it ends in a minute and rightly loses).
    const now = new Date().setHours(12, 0, 0, 0);
    const { pool, router, calls } = await setup(undefined, { now: () => now });
    pool.setWindow("codex", 300);
    await ask(router, user("refactor the whole project"));
    expect(calls[0]).toBe("headless:codex/null");
  });

  it("a connected MCP worker is a candidate, used first while it has daily time", async () => {
    const now = new Date().setHours(12, 0, 0, 0);
    const { pool, router, calls } = await setup(undefined, { now: () => now });
    let seen = now;
    router.setWorkers({ list: () => [{ id: "freebuff", name: "Freebuff", lastSeen: seen }], run: async () => ({ output: "unused", limitReached: false }) });
    // Freebuff has no models in the pool: it is reached only as a worker.
    (pool as unknown as { data: { agents: Record<string, unknown> } }).data.agents.freebuff = { agentId: "freebuff", name: "Freebuff", version: "0.2.36", listedAt: 1, listError: null, listing: "configured only", paid: "none listed", allowPaid: false, spent: { day: "x", probes: 0, tokens: 0 }, window: { minutes: 300, startedAt: null, day: new Date().toLocaleDateString("en-CA"), usedUp: false } };
    const events = await ask(router, user("implement a function that parses CSV lines"));
    expect(calls[0]).toBe("worker:freebuff/null");
    expect(router.decisions.at(-1)?.picked).toBe("freebuff/worker");
    expect(text(events)).toBe("done by freebuff/null");
    // Gone quiet for over 90 seconds: no longer a candidate.
    seen = now - 120_000;
    expect(router.rank("medium").some((c) => c.model.agentId === "freebuff")).toBe(false);
  });

  it("hands the recent conversation to the model with the new request", () => {
    const { task, prompt } = envelopeFor([user("make a calculator"), assistant("Done: index.html and app.js"), user("now add a dark mode")]);
    expect(prompt).toBe("now add a dark mode");
    expect(task).toMatch(/Earlier in this conversation[\s\S]*make a calculator[\s\S]*Done: index.html[\s\S]*The user's request now:\s+now add a dark mode/);
  });

  it("detects ambiguous requests and conflicting instructions when brain is off", async () => {
    const { checkRuleAmbiguity } = await import("../src/router/models.js");
    expect(checkRuleAmbiguity("do the thing with the stuff")).toBe("ambiguous_request");
    expect(checkRuleAmbiguity("can you look at that thing from yesterday")).toBe("ambiguous_request");
    expect(checkRuleAmbiguity("make it better")).toBe("ambiguous_request");
    expect(checkRuleAmbiguity("Run the migration, and don't run the migration")).toBe("conflicting_instructions");
    expect(checkRuleAmbiguity("implement a function that parses CSV lines")).toBeNull();
  });
});
