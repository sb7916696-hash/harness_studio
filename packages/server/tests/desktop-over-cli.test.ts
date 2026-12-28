/**
 * A desktop app is left out while the same product answers over its command line — but only while that command
 * line can really take the step. A command line that is blocked (or paid while paid use is off) must not hide
 * the app: ChatGPT, Codex and Freebuff desktop were never offered this way. Stand-in agents: nothing runs.
 */
import { describe, expect, it } from "vitest";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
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

describe("the window as the way when the command line is not one", () => {
  const connected = { readyApps: () => [{ id: "chatgpt", name: "ChatGPT Desktop" }], openableApps: () => [] };
  const keysOf = async (mr: ModelRouter) => (await mr.rank("medium")).map((c) => c.key);

  it("a window that is already connected stays out too while the command line works", async () => {
    const { mr } = await setup();
    mr.setDesktop(connected as never);
    const keys = await keysOf(mr);
    expect(keys).toContain("codex/default");
    expect(keys).not.toContain("chatgpt/chat");
  });

  it.each([["connected", connected], ["not connected yet", { readyApps: () => [], openableApps: connected.readyApps }]])("is offered when the command line has no working way in: not signed in, not set up or not tested (window %s)", async (_state, desktop) => {
    const { mr } = await setup();
    mr.setDesktop(desktop as never);
    mr.setConnections({ wayFor: () => null, markUnavailable: () => undefined } as never);
    expect(await keysOf(mr)).toEqual(["chatgpt/chat"]);
  });

  it.each([["is not installed", [] as FoundCliAgent[]], ["does not run here", [{ ...AGENTS[0]!, ready: false }]]])("is offered when the command line %s", async (_why, agents) => {
    const pool = new ModelPool(null, { locate: async () => null, version: async () => "1", list: async () => [] });
    pool.setBudget({ autoVerify: false });
    const mr = new ModelRouter(new Router(pool, { agents: async () => agents }));
    mr.setConnections({ wayFor: () => null, markUnavailable: () => undefined } as never);
    mr.setDesktop({ readyApps: () => [], openableApps: () => [{ id: "chatgpt", name: "ChatGPT Desktop" }] } as never);
    expect(await keysOf(mr)).toEqual(["chatgpt/chat"]);
  });

  it("takes over in the same step when the command line fails", async () => {
    const { mr } = await setup();
    const asked: string[] = [];
    mr.setCliRunner(async function* () { asked.push("codex"); yield { type: "exit" as const, code: 1, stderr: "it broke" }; });
    mr.setDesktop({
      ...connected, setNextTitle: () => undefined, view: () => [],
      stream: async function* (id: string) { asked.push(id); yield* [{ type: "text-delta", text: "from the window" }, { type: "finish", reason: "stop" }] as ProviderEvent[]; },
    } as never);
    const req = { model: "auto", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "Explain what a binary search does in this project" }] }], tools: [] } as unknown as HarnessModelRequest;
    let text = "";
    for await (const e of mr.stream({ key: "s", queue: [], current: null, rating: null, resolve: async () => { throw new Error("none"); } } as never, req, process.cwd(), new AbortController().signal)) if (e.type === "text-delta") text += e.text;
    expect(asked).toEqual(["codex", "chatgpt"]);
    expect(text).toContain("from the window");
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
