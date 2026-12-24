/**
 * The window policy inside the real routers: Router.rank, and ModelRouter's ranking, first-prompt
 * tracking and pre-expiry checkpoint. Stand-in agents and a fake clock: nothing real runs.
 */
import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { ModelRouter, type RouteState } from "../src/router/models.js";
import { Router } from "../src/router/router.js";
import type { Chunk, RunRequest } from "../src/router/transports.js";

const m = (agentId: string): Listed => ({ agentId, modelId: "default", label: agentId, access: "login", tier: tierOf("default"), quotaGroup: agentId + ":default", contextWindow: null, tools: true, reasoning: null, released: null });
const AGENTS: FoundCliAgent[] = ["codex", "antigravity-cli", "opencode"].map((id) => ({ id, name: id, path: "x", acp: false, ready: true }));
const t0 = new Date(2026, 10, 6, 9, 0, 0).getTime();
const MIN = 60_000;
const user = (text: string): CanonicalMessage => ({ id: "u", role: "user", blocks: [{ kind: "text", text }] });

async function setup() {
  const clock = { now: t0 };
  const setAside: string[] = [];
  const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [m(id)], now: () => clock.now, setAside: (id) => setAside.push(id) });
  pool.setBudget({ autoVerify: false });
  await pool.refresh(["codex", "antigravity-cli", "opencode"]);
  const router = new Router(pool, { now: () => clock.now, agents: async () => AGENTS });
  return { clock, pool, router, setAside };
}

const windowOf = (pool: ModelPool, id: string) => pool.view().agents.find((a) => a.agentId === id)?.window;

describe("Router.rank with windows", () => {
  it("apps without a window rank exactly as before", async () => {
    const { router } = await setup();
    expect(router.rank("medium")).toHaveLength(3);
    expect(router.rank("medium").every((c) => !/time window/.test(c.why))).toBe(true);
  });

  it("an open window is spent first, the soonest-ending one first, and the last one again (sticky)", async () => {
    const { clock, pool, router } = await setup();
    pool.setWindow("codex", 60);
    pool.setWindow("antigravity-cli", 300);
    expect(router.rank("medium")[0]!.model.agentId).toBe("codex"); // 60 min, not started: soonest loss
    router.noteWindowUse("antigravity-cli");
    clock.now += 30 * MIN;
    router.noteWindowUse("codex"); // codex ends 10:30, agy ends 14:00
    expect(router.rank("medium")[0]!.model.agentId).toBe("codex"); // sticky and soonest
    clock.now += 5 * MIN;
    router.noteWindowUse("antigravity-cli"); // the last task went to agy: stay on it
    const top = router.rank("medium")[0]!;
    expect(top.model.agentId).toBe("antigravity-cli");
    expect(top.why).toMatch(/same app as the last task/);
    expect(windowOf(pool, "codex")?.starts).toBe(1);
  });

  it("a window too short for the task is not started when progress cannot be saved", async () => {
    const { clock, pool, router } = await setup();
    pool.setWindow("codex", 60);
    router.noteWindowUse("codex");
    clock.now += 52 * MIN; // 8 min left, a hard task is estimated at 20
    router.windowSettings.canCheckpoint = false;
    expect(router.rank("hard").at(-1)!.model.agentId).toBe("codex");
    router.windowSettings.canCheckpoint = true;
    expect(router.rank("hard")[0]!.model.agentId).toBe("codex");
  });

  it("an expired window is dropped, and a stale timer from yesterday cannot use up today's", async () => {
    const { clock, pool, router, setAside } = await setup();
    pool.setWindow("codex", 60);
    router.noteWindowUse("codex");
    clock.now += 61 * MIN;
    expect(router.rank("medium").some((c) => c.model.agentId === "codex")).toBe(false);
    expect(setAside).toContain("codex");
    clock.now = new Date(2026, 10, 7, 8, 0, 0).getTime();
    expect(router.rank("medium")[0]!.model.agentId).toBe("codex"); // midnight reset: fresh again
    (pool as unknown as { expire(id: string): void }).expire("codex"); // a leftover timer firing
    expect(router.rank("medium")[0]!.model.agentId).toBe("codex");
  });
});

describe("a time window is not worth going first for every task", () => {
  it("an app that is not worth it keeps its place by score, and its window is not lost from the list", async () => {
    const { pool, router } = await setup();
    pool.setWindow("codex", 60);
    const items = [{ id: "opencode", score: 60 }, { id: "codex", score: -7 }];
    const order = (worth?: (c: { id: string }) => boolean) => router.orderByWindows(items, (c) => ({ id: c.id, appId: c.id }), "medium", undefined, worth).map((x) => x.item.id);
    expect(order()).toEqual(["codex", "opencode"]);
    expect(order(() => false)).toEqual(["opencode", "codex"]);
  });
});

describe("ModelRouter with windows", () => {
  async function build() {
    const base = await setup();
    const calls: string[] = [];
    const run = async function* (req: RunRequest): AsyncGenerator<Chunk> {
      calls.push(req.agentId);
      yield { type: "text", text: "ok from " + req.agentId };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const mr = new ModelRouter(base.router);
    const way = { args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS" as const, model: null, id: "proved" };
    mr.setConnections({ wayFor: () => way, markUnavailable: () => undefined } as never);
    mr.setCliRunner(run);
    const state: RouteState = { key: "k", current: null, queue: [], rating: null, resolve: async () => { throw new Error("no direct models"); } };
    const step = async (messages: CanonicalMessage[]) => {
      const events: Array<{ type: string; text?: string }> = [];
      for await (const e of mr.stream(state, { model: "x", messages, tools: [] } as never, "C:/work", new AbortController().signal)) events.push(e as { type: string; text?: string });
      return events;
    };
    return { ...base, mr, state, calls, step };
  }

  it("the windowed app takes the task, its window starts on that first prompt, and the next task stays on it", async () => {
    const { pool, state, calls, step, clock } = await build();
    pool.setWindow("codex", 60);
    expect(windowOf(pool, "codex")?.startedAt).toBeNull();
    await step([user("implement a parser for csv files")]);
    expect(calls).toEqual(["codex"]);
    expect(windowOf(pool, "codex")?.startedAt).toBe(clock.now);
    state.current = null;
    clock.now += 10 * MIN;
    await step([user("now add tests for it")]);
    expect(calls).toEqual(["codex", "codex"]);
  });

  it("saves the task and hands it to the next model before the window ends", async () => {
    const { pool, router, state, calls, step, clock } = await build();
    pool.setWindow("codex", 60);
    const history: CanonicalMessage[] = [user("implement a parser for csv files")];
    await step(history);
    expect(state.current?.key).toBe("codex/default");
    // The loop continues the same task after a tool result; 58 of 60 minutes have gone.
    clock.now += 58 * MIN;
    const handoffs: string[] = [];
    state.recordHandoff = (h) => handoffs.push(h.reason);
    const more = [
      ...history,
      { id: "a", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t1", toolName: "Write", input: { file_path: "C:/work/a.ts", content: "x" } }] },
      { id: "r", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t1", content: [{ kind: "text", text: "ok" }], isError: false }] },
    ] as CanonicalMessage[];
    const events = await step(more);
    expect(calls.at(-1)).not.toBe("codex");
    expect(events.some((e) => e.type === "thinking-delta" && /window ends/.test(e.text ?? ""))).toBe(true);
    expect(router.restOf("codex/default")).toBeDefined();
    expect(handoffs.join()).toMatch(/time window ends/);
  });

  it("a task keeps its model while the window is not near its end", async () => {
    const { pool, state, calls, step, clock } = await build();
    pool.setWindow("codex", 60);
    const history = [user("implement a parser for csv files")];
    await step(history);
    clock.now += 20 * MIN;
    await step([...history, { id: "r", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t1", content: [{ kind: "text", text: "ok" }], isError: false }] }] as CanonicalMessage[]);
    expect(state.current?.key).toBe("codex/default");
    expect(calls).toEqual(["codex", "codex"]);
  });
});
