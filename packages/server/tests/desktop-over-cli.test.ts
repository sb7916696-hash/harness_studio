/**
 * A desktop app is left out while the same product answers over its command line — but only while that command
 * line can really take the step. A command line that is blocked (or paid while paid use is off) must not hide
 * the app: ChatGPT, Codex and Freebuff desktop were never offered this way. Stand-in agents: nothing runs.
 */
import { describe, expect, it } from "vitest";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { ModelRouter } from "../src/router/models.js";
import { Router } from "../src/router/router.js";

const listed = (agentId: string): Listed => ({
  agentId,
  modelId: "default",
  label: agentId,
  access: "login",
  tier: tierOf("default"),
  quotaGroup: agentId + ":default",
  contextWindow: null,
  tools: true,
  reasoning: null,
  released: null,
});

const AGENTS: FoundCliAgent[] = [{ id: "codex", name: "Codex", path: "x", acp: false, ready: true }];

async function setup() {
  const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [listed(id)] });
  pool.setBudget({ autoVerify: false });
  await pool.refresh(["codex"]);
  const router = new Router(pool, { agents: async () => AGENTS });
  const mr = new ModelRouter(router);
  mr.setConnections({ wayFor: () => ({ args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS", model: null, id: "proved" }), markUnavailable: () => undefined } as never);
  // ChatGPT desktop is installed but not connected yet: it is the on-demand app under test (its CLI is codex).
  mr.setDesktop({ readyApps: () => [], openableApps: () => [{ id: "chatgpt", name: "ChatGPT Desktop" }] } as never);
  return { mr, pool };
}

describe("a desktop app whose command line is also a candidate", () => {
  it("stays out while that command line works", async () => {
    const { mr } = await setup();
    const keys = (await mr.rank("medium")).map((c) => c.key);
    expect(keys).toContain("codex/default");
    expect(keys).not.toContain("chatgpt/chat");
  });

  it("is offered while that command line works when the user chose the app by name", async () => {
    const { mr } = await setup();
    mr.setDesktop({ readyApps: () => [], openableApps: () => [], choosableApps: () => [{ id: "chatgpt", name: "ChatGPT Desktop", connected: false }] } as never);
    const picked = await mr.rank("medium", { onlyApp: "chatgpt" });
    expect(picked.map((c) => [c.key, c.kind === "desktop-text" && c.named])).toEqual([["chatgpt/chat", true]]);
    expect((await mr.rank("medium")).map((c) => c.key)).not.toContain("chatgpt/chat");
  });

  it("is offered once that command line is blocked", async () => {
    const { mr } = await setup();
    mr.blocked = /codex/i;
    const keys = (await mr.rank("medium")).map((c) => c.key);
    expect(keys).not.toContain("codex/default");
    expect(keys).toContain("chatgpt/chat");
  });

  it("is offered while that command line is resting after a limit", async () => {
    const { mr } = await setup();
    mr.router.rest("codex/default", 60 * 60_000, "limit: 429", "RATE_LIMITED");
    const keys = (await mr.rank("medium")).map((c) => c.key);
    expect(keys).not.toContain("codex/default");
    expect(keys).toContain("chatgpt/chat");
  });
});

describe("desktop-only scope", () => {
  it("offers the desktop apps alone: no command line, and no scan to find one", async () => {
    const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [listed(id)] });
    pool.setBudget({ autoVerify: false });
    await pool.refresh(["codex"]);
    // A scan would be seen here: desktop-only routing must not look for CLI agents at all.
    const router = new Router(pool, { agents: async () => { throw new Error("the CLI scan ran"); } });
    const mr = new ModelRouter(router);
    mr.setConnections({ wayFor: () => ({ args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS", model: null, id: "proved" }), markUnavailable: () => undefined } as never);
    mr.setDesktop({ readyApps: () => [], openableApps: () => [{ id: "chatgpt", name: "ChatGPT Desktop" }] } as never);
    mr.setPolicy({ mayActDirectly: () => false, desktopOnly: () => true });
    const keys = (await mr.rank("medium")).map((c) => c.key);
    expect(keys).not.toContain("codex/default");
    expect(keys).toContain("chatgpt/chat");
  });
});
