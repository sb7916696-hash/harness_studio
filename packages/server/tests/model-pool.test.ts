/**
 * The model pool with stand-in agents: no real agent runs and no tokens are spent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { accessOf, ModelPool, tierOf, usageFrom, type Listed } from "../src/model-pool.js";

const m = (agentId: string, modelId: string, access: Listed["access"], extra: Partial<Listed> = {}): Listed => ({
  agentId, modelId, label: modelId, access, tier: tierOf(modelId), quotaGroup: agentId + ":" + modelId.split("/")[0] + ":" + access, contextWindow: 128_000, tools: true, reasoning: null, released: null, ...extra,
});

function makePool(lists: Record<string, Listed[]>, opts: { now?: () => number; probeOk?: (model: string | null) => boolean; budget?: number } = {}) {
  const probes: Array<{ agentId: string; model: string | null }> = [];
  const setAside: Array<{ agentId: string; until: number | null }> = [];
  const pool = new ModelPool(null, {
    locate: async () => "C:/fake/agent.exe",
    version: async () => "1.0.0",
    list: async (agentId) => lists[agentId] ?? [],
    probe: async (agentId, _file, model) => {
      probes.push({ agentId, model });
      const ok = opts.probeOk?.(model) ?? true;
      return { ok, ms: 1200, output: ok ? '{"usage":{"input_tokens":300,"output_tokens":2}} PONG' : "Error: insufficient credit" };
    },
    setAside: (agentId, _reason, until) => setAside.push({ agentId, until }),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  pool.setBudget({ autoVerify: false, ...(opts.budget !== undefined ? { probesPerAgentPerDay: opts.budget } : {}) });
  return { pool, probes, setAside };
}

describe("model pool", () => {
  it("tiers models by name and reads usage from agent output, with no calls", () => {
    expect(tierOf("gemini-3.8-flash-low")).toBe("fast");
    expect(tierOf("claude-opus-4-6-thinking")).toBe("strong");
    expect(tierOf("opencode/claude-sonnet-5")).toBe("balanced");
    expect(tierOf("gpt-oss-120b-medium")).toBe("strong");
    expect(usageFrom('{"usage":{"input_tokens":24971,"output_tokens":2}}')).toEqual({ input: 24971, output: 2 });
    expect(usageFrom("tokens used\n10,839\nPONG")).toEqual({ input: 10839, output: null });
  });

  it("calls a model free only with a reason: local, named free, or OpenCode's own zero price", () => {
    expect(accessOf("ollama/qwen2.5-coder:7b", "", "ollama", { input: 0, output: 0 })).toBe("free");
    expect(accessOf("openrouter/x:free", "", "openrouter", { input: 0, output: 0 })).toBe("free");
    expect(accessOf("opencode/big-pickle", "Big Pickle", "opencode", { input: 0, output: 0 })).toBe("free");
    // A provider the user configured with no prices: not proof of free.
    expect(accessOf("anthropic/claude-opus-4-1", "", "anthropic", { input: 0, output: 0 })).toBe("unknown");
    expect(accessOf("anthropic/claude-opus-5", "", "anthropic", { input: 15, output: 75 })).toBe("paid");
  });

  it("tests one model per quota group, the cheapest, and never a paid one by itself", async () => {
    const { pool, probes } = makePool({
      opencode: [m("opencode", "opencode/big-free", "free", { tier: "strong" }), m("opencode", "opencode/tiny-free", "free", { tier: "fast" }), m("opencode", "opencode/claude-opus-5", "paid")],
    });
    await pool.refresh(["opencode"]);
    await pool.verifyGroups();
    expect(probes).toEqual([{ agentId: "opencode", model: "opencode/tiny-free" }]);
    const view = pool.view();
    expect(view.models.find((x) => x.modelId === "opencode/tiny-free")?.state).toBe("tested");
    expect(view.models.find((x) => x.modelId === "opencode/big-free")?.reason).toMatch(/proved the same login works/);
    expect(view.models.find((x) => x.modelId === "opencode/claude-opus-5")?.state).toBe("paid (not tested)");
    // The cost of the test is kept.
    expect(view.agents[0]!.spent.tokens).toBe(302);
    // A tested model isn't tested again on the same agent version.
    await pool.verifyGroups();
    expect(probes).toHaveLength(1);
  });

  it("within a group of same-tier variants, tests the low one", async () => {
    const g = "antigravity-cli:gemini";
    const { pool, probes } = makePool({ "antigravity-cli": ["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"].map((id) => m("antigravity-cli", id, "login", { quotaGroup: g })) });
    await pool.refresh(["antigravity-cli"]);
    await pool.verifyGroups();
    expect(probes.map((p) => p.model)).toEqual(["gemini-3.8-flash-low"]);
  });

  it("uses free models only until paid access is checked and works", async () => {
    const { pool, probes } = makePool({ opencode: [m("opencode", "opencode/a-free", "free"), m("opencode", "opencode/pro-model", "paid")] });
    await pool.refresh(["opencode"]);
    expect(pool.usableModels("opencode").map((x) => x.modelId)).toEqual(["opencode/a-free"]);
    // Testing a paid model is refused without the user's OK.
    await pool.test("opencode/opencode/pro-model");
    expect(probes).toHaveLength(0);
    await pool.checkPaid("opencode");
    expect(probes.map((p) => p.model)).toEqual(["opencode/pro-model"]);
    expect(pool.view().agents[0]!.paid).toBe("working");
    expect(pool.usableModels("opencode").map((x) => x.modelId)).toContain("opencode/pro-model");
  });

  it("a paid model that fails its test stays unused", async () => {
    const { pool } = makePool({ opencode: [m("opencode", "opencode/a-free", "free"), m("opencode", "opencode/pro-model", "paid")] }, { probeOk: (model) => model !== "opencode/pro-model" });
    await pool.refresh(["opencode"]);
    await pool.checkPaid("opencode");
    expect(pool.view().agents[0]!.paid).toBe("not working");
    expect(pool.usableModels("opencode").map((x) => x.modelId)).toEqual(["opencode/a-free"]);
  });

  it("notices new models, gone models and newly listed paid models on the next listing", async () => {
    const lists: Record<string, Listed[]> = { opencode: [m("opencode", "opencode/a-free", "free")] };
    const { pool } = makePool(lists);
    await pool.refresh(["opencode"]);
    lists.opencode = [m("opencode", "opencode/b-free", "free"), m("opencode", "opencode/new-pro", "paid")];
    await pool.refresh(["opencode"]);
    const text = pool.view().changes.map((c) => c.text).join("\n");
    expect(text).toMatch(/New: opencode\/b-free, opencode\/new-pro/);
    expect(text).toMatch(/a-free is no longer listed/);
    expect(text).toMatch(/Paid models appeared/);
    expect(pool.view().models.find((x) => x.modelId === "opencode/a-free")?.state).toBe("excluded");
  });

  it("keeps to the daily test budget", async () => {
    const { pool, probes } = makePool({ opencode: [m("opencode", "a/x-free", "free"), m("opencode", "b/y-free", "free"), m("opencode", "c/z-free", "free")] }, { budget: 2 });
    await pool.refresh(["opencode"]);
    await pool.verifyGroups();
    expect(probes).toHaveLength(2);
    expect(pool.view().models.find((x) => x.modelId === "c/z-free")?.reason).toMatch(/budget/);
  });

  it("a window saved without an answer behind it (an app only tried) is given back on load; a real one stays", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pool-window-")), "model-pool.json");
    const now = new Date(2026, 10, 6, 15, 0, 0).getTime();
    const agent = (id: string, answered: boolean) => ({ agentId: id, name: id, version: "1", listedAt: now, listError: null, listing: "listed", paid: "none listed", allowPaid: false, spent: { day: "2026-11-06", probes: 0, tokens: 0 }, window: { minutes: 300, startedAt: now - 294 * 60_000, day: "2026-11-06", usedUp: false, ...(answered ? { answered: true } : {}) } });
    fs.writeFileSync(file, JSON.stringify({ version: 1, budget: {}, agents: { tried: agent("tried", false), used: agent("used", true) }, models: {}, changes: [] }));
    const pool = new ModelPool(file, { now: () => now });
    expect(pool.minutesLeft("tried")).toBe(300);
    expect(pool.minutesLeft("used")).toBe(6);
  });

  it("a daily time window is spent first, then set aside until midnight, and comes back the next day", async () => {
    let now = new Date(2026, 10, 6, 9, 0, 0).getTime();
    const { pool, setAside } = makePool({ freebuff: [m("freebuff", "default", "free")] }, { now: () => now });
    await pool.refresh(["opencode"]);
    // Freebuff isn't a CLI agent here, so the window is shown on a stand-in agent.
    await pool.refresh(["codex"]);
    pool.setWindow("codex", 60);
    expect(pool.spendFirst("codex")).toBe(true);
    expect(pool.minutesLeft("codex")).toBe(60);
    pool.noteUse("codex");
    now += 30 * 60_000;
    expect(pool.minutesLeft("codex")).toBe(30);
    expect(pool.spendFirst("codex")).toBe(true);
    now += 31 * 60_000;
    expect(pool.spendFirst("codex")).toBe(false);
    expect(setAside).toEqual([{ agentId: "codex", until: new Date(2026, 10, 7, 0, 0, 0).getTime() }]);
    expect(pool.minutesLeft("codex")).toBe(0);
    now = new Date(2026, 10, 7, 8, 0, 0).getTime();
    expect(pool.spendFirst("codex")).toBe(true);
    expect(pool.minutesLeft("codex")).toBe(60);
  });

  it("a connection proof counts as the model's test: no second prompt is sent", async () => {
    const { pool, probes } = makePool({ codex: [m("codex", "flash-lite", "login")] });
    await pool.refresh(["codex"]);
    pool.recordProof("codex", "flash-lite", { ok: true, ms: 900 });
    const model = pool.view().models.find((x) => x.modelId === "flash-lite");
    expect(model?.probe?.ok).toBe(true);
    await pool.verifyGroups();
    expect(probes.length).toBe(0);
  });

  it("automatic model tests are off unless the user turned them on", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pool-")), "pool.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, budget: { probesPerAgentPerDay: 3, autoVerify: true }, agents: {}, models: {}, changes: [] }));
    expect(new ModelPool(file, {}).view().budget.autoVerify).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ version: 1, budget: { probesPerAgentPerDay: 3, autoVerify: true, autoVerifyChosen: true }, agents: {}, models: {}, changes: [] }));
    expect(new ModelPool(file, {}).view().budget.autoVerify).toBe(true);
  });
});
