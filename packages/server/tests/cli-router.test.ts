import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { CliRouter, envelopeFor, ratePrompt, type AgentChunk } from "../src/cli-router.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";

const user = (text: string): CanonicalMessage => ({ id: "u" + Math.random(), role: "user", blocks: [{ kind: "text", text }] });
const assistant = (text: string): CanonicalMessage => ({ id: "a" + Math.random(), role: "assistant", blocks: [{ kind: "text", text }] });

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
  ];
  for (const [prompt, level] of table) {
    it(level + ": " + prompt, () => expect(ratePrompt(prompt).level).toBe(level));
  }
  it("a stack trace and several files push a prompt up", () => {
    expect(ratePrompt("TypeError: x is undefined\n    at run (src/a.ts:3)\n see src/a.ts src/b.ts src/c.ts").level).toBe("hard");
  });
});

const m = (agentId: string, modelId: string, access: Listed["access"] = "free"): Listed => ({ agentId, modelId, label: modelId, access, tier: tierOf(modelId), quotaGroup: agentId + ":" + modelId, contextWindow: null, tools: true, reasoning: null, released: null });

async function setup(runs: Record<string, AgentChunk[]>) {
  const pool = new ModelPool(null, {
    locate: async () => "C:/fake.exe",
    version: async () => "1",
    list: async (agentId) => ({
      "antigravity-cli": [m("antigravity-cli", "gemini-3.8-flash-low", "login"), m("antigravity-cli", "claude-opus-4-6-thinking", "login")],
      opencode: [m("opencode", "opencode/big-pickle"), m("opencode", "opencode/mini-free")],
    })[agentId] ?? [],
  });
  pool.setBudget({ autoVerify: false });
  await pool.refresh(["antigravity-cli", "opencode"]);
  const calls: string[] = [];
  const router = new CliRouter(pool, {
    run: async function* (agentId, model) {
      calls.push(agentId + "/" + model);
      for (const c of runs[agentId + "/" + model] ?? [{ type: "text", text: "done by " + model }, { type: "exit", code: 0, stderr: "" }]) yield c;
    },
  });
  return { pool, router, calls };
}

async function collect(router: CliRouter, prompt: string) {
  const events = [];
  for await (const e of router.route([user(prompt)], "C:/work", "edit", new AbortController().signal)) events.push(e);
  return events;
}

describe("CLI router", () => {
  it("sends a hard prompt to a strong model and an easy one to a fast model, across agents", async () => {
    const { router, calls } = await setup({});
    await collect(router, "refactor the whole project to use dependency injection");
    expect(calls.at(-1)).toBe("antigravity-cli/claude-opus-4-6-thinking");
    await collect(router, "fix the typo in README.md");
    expect(["antigravity-cli/gemini-3.8-flash-low", "opencode/opencode/mini-free"]).toContain(calls.at(-1));
    await collect(router, "implement a function that parses CSV lines");
    expect(calls.at(-1)).toBe("opencode/opencode/big-pickle");
  });

  it("falls back to the next model on a limit, and keeps that model on cooldown", async () => {
    const { router, calls } = await setup({
      "antigravity-cli/claude-opus-4-6-thinking": [{ type: "exit", code: 1, stderr: "Error: You have exceeded your usage limit. Try later." }],
    });
    const events = await collect(router, "refactor the whole project to use dependency injection");
    expect(calls).toEqual(["antigravity-cli/claude-opus-4-6-thinking", expect.any(String)]);
    expect(events.some((e) => e.type === "text-delta" && e.text.startsWith("done by"))).toBe(true);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
    expect(router.cooldownList()[0]?.key).toBe("antigravity-cli/claude-opus-4-6-thinking");
    // The next hard prompt skips it without trying.
    calls.length = 0;
    await collect(router, "find the memory leak in the websocket server");
    expect(calls[0]).not.toBe("antigravity-cli/claude-opus-4-6-thinking");
    expect(router.decisions.at(-2)?.tried.map((t) => t.result)).toEqual(["limit", "answered"]);
  });

  it("says when every model is out, instead of failing silently", async () => {
    const out: AgentChunk[] = [{ type: "exit", code: 1, stderr: "429 Too Many Requests" }];
    const { router } = await setup({
      "antigravity-cli/claude-opus-4-6-thinking": out, "antigravity-cli/gemini-3.8-flash-low": out, "opencode/opencode/big-pickle": out, "opencode/opencode/mini-free": out,
    });
    const events = await collect(router, "build a todo app");
    expect(events.at(-1)?.type).toBe("error");
    const again = await collect(router, "build a todo app");
    expect(again.at(-1)).toMatchObject({ type: "error", error: { detail: expect.stringMatching(/cooldown/) } });
  });

  it("a model with an open daily window is used first", async () => {
    const { pool, router, calls } = await setup({});
    pool.setWindow("opencode", 60);
    await collect(router, "refactor the whole project");
    expect(calls[0]?.startsWith("opencode/")).toBe(true);
  });

  it("hands the recent conversation to the model with the new request", () => {
    const { task, prompt } = envelopeFor([user("make a calculator"), assistant("Done: index.html and app.js"), user("now add a dark mode")]);
    expect(prompt).toBe("now add a dark mode");
    expect(task).toMatch(/Earlier in this conversation[\s\S]*make a calculator[\s\S]*Done: index.html[\s\S]*The user's request now:\s+now add a dark mode/);
  });
});
