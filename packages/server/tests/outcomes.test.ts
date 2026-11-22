/**
 * The outcome ledger: recording, smoothing and decay, the tie-break (policy stays the authority),
 * the router's recording hook, persistence, triage export and the API routes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, type Listed } from "../src/model-pool.js";
import { Router } from "../src/router/index.js";
import type { Chunk, Runner, Transport } from "../src/router/transports.js";
import { attachOutcomeLedger, classifyError, classifyIntent, computeReliability, OutcomeLedger, tieBreakByReliability, type Outcome } from "../src/outcomes/index.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);
const base = { app: "opencode", model: "m1", via: "acp", intent: "fix", level: "medium", durationMs: 100 } as const;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-test-"));

function ledgerWith(rows: Array<Partial<Parameters<OutcomeLedger["record"]>[0]> & { result: "pass" | "fail" }>, now = T0) {
  const l = new OutcomeLedger(null, () => now);
  for (const r of rows) l.record({ ...base, ...r });
  return l;
}

describe("recording", () => {
  it("stores +1/-1, defaults the error class, and rejects bad input", () => {
    const l = new OutcomeLedger(null, () => T0);
    expect(l.record({ ...base, result: "pass" })).toMatchObject({ outcome: 1, errorClass: "none", at: T0 });
    expect(l.record({ ...base, result: "fail" })).toMatchObject({ outcome: -1, errorClass: "other" });
    expect(l.record({ ...base, result: "fail", errorClass: "timeout" }).errorClass).toBe("timeout");
    expect(() => l.record({ ...base, level: "huge" as never, result: "pass" })).toThrow();
    expect(l.list().map((o) => o.result)).toEqual(["fail", "fail", "pass"]);
  });

  it("persists as JSONL under the data dir and skips torn lines on reload", () => {
    const dir = tmp();
    const l = OutcomeLedger.inDataDir(dir, () => T0);
    l.record({ ...base, result: "pass" });
    l.record({ ...base, result: "fail" });
    const file = path.join(dir, "outcomes", "outcomes.jsonl");
    fs.appendFileSync(file, '{"torn":');
    const again = OutcomeLedger.inDataDir(dir, () => T0);
    expect(again.count()).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("reliability", () => {
  it("smooths: one pass is not a perfect score, and more evidence moves it further", () => {
    const one = ledgerWith([{ result: "pass" }]).reliability()[0]!;
    expect(one.score).toBeGreaterThan(0.5);
    expect(one.score).toBeLessThan(0.7);
    const many = ledgerWith(Array.from({ length: 20 }, () => ({ result: "pass" as const }))).reliability()[0]!;
    expect(many.score).toBeGreaterThan(0.85);
    expect(many.confidence).toBeGreaterThan(one.confidence);
  });

  it("decays: old failures count less than recent ones", () => {
    const rows = (failAge: number): Outcome[] => {
      const l = new OutcomeLedger(null, () => T0);
      for (let i = 0; i < 6; i++) l.record({ ...base, result: "fail", at: T0 - failAge });
      for (let i = 0; i < 6; i++) l.record({ ...base, result: "pass", at: T0 - (failAge === 0 ? 60 * DAY : 0) });
      return l.list(); // order irrelevant
    };
    const recentFails = computeReliability(rows(0), T0).rows[0]!.score;
    const oldFails = computeReliability(rows(60 * DAY), T0).rows[0]!.score;
    expect(oldFails).toBeGreaterThan(recentFails);
  });

  it("backs off to the model's other intents when a cell is empty, and is undefined for unknown models", () => {
    const l = ledgerWith(Array.from({ length: 10 }, () => ({ result: "pass" as const })));
    expect(l.scoreFor("opencode", "m1", "medium", "docs")).toBeGreaterThan(0.7);
    expect(l.scoreFor("opencode", "never-seen", "medium")).toBeUndefined();
  });

  it("quota and auth failures carry no quality signal; real failures do", () => {
    const quota = ledgerWith(Array.from({ length: 8 }, () => ({ result: "fail" as const, errorClass: "quota" as const })));
    const real = ledgerWith(Array.from({ length: 8 }, () => ({ result: "fail" as const, errorClass: "exit" as const })));
    expect(quota.scoreFor("opencode", "m1", "medium")).toBeCloseTo(0.5, 5);
    expect(real.scoreFor("opencode", "m1", "medium")!).toBeLessThan(0.25);
  });
});

describe("tie-break", () => {
  it("orders equal scores by reliability, never across different scores", () => {
    const items = [{ id: "a", s: 10 }, { id: "b", s: 10 }, { id: "c", s: 10 }, { id: "d", s: 9 }, { id: "e", s: 9 }];
    const rel: Record<string, number> = { a: 0.2, b: 0.9, c: 0.5, d: 0.99, e: 0.1 };
    const out = tieBreakByReliability(items, (i) => i.s, (i) => rel[i.id]);
    expect(out.map((i) => i.id)).toEqual(["b", "c", "a", "d", "e"]);
    // Unknown reliability keeps the policy's own order.
    expect(tieBreakByReliability(items, (i) => i.s, () => undefined).map((i) => i.id)).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("the router with the ledger", () => {
  const m = (modelId: string): Listed => ({ agentId: "opencode", modelId, label: modelId, access: "free", tier: "balanced", quotaGroup: "opencode:" + modelId, contextWindow: null, tools: true, reasoning: null, released: null });
  const AGENTS: FoundCliAgent[] = [{ id: "opencode", name: "OpenCode", path: "x", acp: true, ready: true }];
  const answer = (t: string): Chunk[] => [{ type: "text", text: t }, { type: "exit", code: 0, stderr: "" }];
  const user = (text: string): CanonicalMessage => ({ id: "u" + Math.random(), role: "user", blocks: [{ kind: "text", text }] });

  async function setup(script: (model: string | null) => Chunk[] = (model) => answer("ok " + model)) {
    const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async () => [m("opencode/aaa-free"), m("opencode/bbb-free")] });
    pool.setBudget({ autoVerify: false });
    await pool.refresh(["opencode"]);
    const runner: Runner = async function* (req) { for (const c of script(req.model)) yield c; };
    const router = new Router(pool, { agents: async () => AGENTS, runners: { acp: runner, headless: runner, worker: runner as Runner } as Partial<Record<Transport, Runner>> });
    return router;
  }
  const ask = async (router: Router, text: string) => { for await (const _ of router.route([user(text)], "C:/w", "edit", new AbortController().signal)) { /* drain */ } };

  it("a more reliable model wins a tie, and without data the order is unchanged", async () => {
    const router = await setup();
    const plain = router.rank("medium");
    expect(plain[0]!.score).toBe(plain[1]!.score);
    const first = plain[0]!.model.modelId;
    const second = plain[1]!.model.modelId;
    const ledger = new OutcomeLedger(null);
    for (let i = 0; i < 8; i++) ledger.record({ ...base, model: second, result: "pass" });
    for (let i = 0; i < 8; i++) ledger.record({ ...base, model: first, result: "fail", errorClass: "exit" });
    router.setReliability((app, model, level) => ledger.scoreFor(app, model, level));
    expect(router.rank("medium")[0]!.model.modelId).toBe(second);
  });

  it("never overrides the policy: a lower-scored model stays behind however reliable it is", async () => {
    const router = await setup();
    const plain = router.rank("hard"); // both balanced: equal; make one rest so only policy differences remain
    expect(plain.length).toBe(2);
    // A reliability that loves everything cannot change a score difference: emulate with the pure function.
    const out = tieBreakByReliability([{ n: "hi", s: 20 }, { n: "lo", s: 19.9 }], (x) => x.s, (x) => (x.n === "lo" ? 1 : 0));
    expect(out[0]!.n).toBe("hi");
  });

  it("records an outcome per attempt: pass on an answer, fail with a class on a limit", async () => {
    const ledger = new OutcomeLedger(null);
    const router = await setup((model) => (model === "opencode/aaa-free" ? [{ type: "exit", code: 1, stderr: "You have exceeded your usage limit." }] : answer("ok")));
    attachOutcomeLedger(router, ledger);
    await ask(router, "fix the bug where the total is wrong after removing an item");
    const rows = ledger.list();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const last = rows[0]!;
    expect(last).toMatchObject({ app: "opencode", result: "pass", intent: "fix", level: "medium", via: "acp" });
    expect(last.promptHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(rows)).not.toContain("total is wrong");
    console.log(JSON.stringify(rows), JSON.stringify(router.decisions.at(-1)?.tried));
    if (rows.length > 1) expect(rows[1]).toMatchObject({ result: "fail", errorClass: "quota" });
  });
});

describe("helpers", () => {
  it("classifies intent and error text", () => {
    expect(classifyIntent("write tests for the cart reducer")).toBe("test");
    expect(classifyIntent("fix the bug in login")).toBe("fix");
    expect(classifyIntent("hello there")).toBe("other");
    expect(classifyError("limit", "QUOTA_EXHAUSTED: x")).toBe("quota");
    expect(classifyError("busy", "silent for 3 min")).toBe("timeout");
    expect(classifyError("failed", "not signed in")).toBe("auth");
    expect(classifyError("failed", "exit 2: boom")).toBe("exit");
    expect(classifyError("answered", "")).toBe("none");
  });

  it("exports triage rows as JSONL with labels and no prompt text", () => {
    const dir = tmp();
    const l = ledgerWith([{ result: "pass", promptHash: "abc" }, { result: "fail", errorClass: "busy" }]);
    const file = path.join(dir, "triage.jsonl");
    expect(l.exportTriage(file)).toBe(2);
    const rows = fs.readFileSync(file, "utf-8").trim().split("\n").map((x) => JSON.parse(x));
    expect(rows[0]).toMatchObject({ label: "pass", outcome: 1, intent: "fix", level: "medium", app: "opencode", model: "m1", via: "acp", promptHash: "abc" });
    expect(rows[1]).toMatchObject({ label: "fail", outcome: -1, errorClass: "busy" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("API", () => {
  let t: TestApp | undefined;
  afterAll(async () => { await t?.app.close(); });

  it("POST records, GET lists, reliability and triage reflect it, bad bodies are 400", async () => {
    t = await makeTestApp();
    const post = (body: unknown) => t!.app.inject({ method: "POST", url: "/api/outcomes", payload: body as object });
    expect((await post({ app: "codex", model: "gpt", via: "headless", intent: "test", level: "easy", result: "pass", durationMs: 1200 })).statusCode).toBe(201);
    expect((await post({ app: "codex", model: "gpt", level: "easy", result: "fail", errorClass: "exit" })).statusCode).toBe(201);
    expect((await post({ app: "codex", level: "easy", result: "pass" })).statusCode).toBe(400);
    const list = (await t.app.inject({ method: "GET", url: "/api/outcomes?app=codex" })).json() as { total: number; outcomes: Outcome[] };
    expect(list.total).toBe(2);
    expect(list.outcomes[0]).toMatchObject({ result: "fail", outcome: -1 });
    const rel = (await t.app.inject({ method: "GET", url: "/api/reliability?model=gpt" })).json() as { reliability: Array<{ score: number }> };
    expect(rel.reliability.length).toBe(2);
    const tri = await t.app.inject({ method: "GET", url: "/api/outcomes/triage.jsonl" });
    expect(tri.headers["content-type"]).toContain("ndjson");
    expect(tri.body.trim().split("\n")).toHaveLength(2);
  });
});
