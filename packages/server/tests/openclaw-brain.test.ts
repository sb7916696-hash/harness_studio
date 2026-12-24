/** The routing brain: request/answer wire, policy on the facts, fallback to the rules, settings, router wiring. */
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { ModelRouter, type RouteState } from "../src/router/models.js";
import { Router } from "../src/router/router.js";
import type { Chunk, RunRequest } from "../src/router/transports.js";
import { OpenClawClient } from "../src/openclaw/client.js";
import { openClawClassifyError, openClawDecide } from "../src/openclaw/brain.js";
import { buildRouteArgs, parseRouteFacts, DecisionWireError } from "../src/openclaw/decision-wire.js";
import { OpenClawService, type OpenClawServiceDeps, type SecretVault } from "../src/openclaw/service.js";
import type { WireCandidate } from "../src/openclaw/policy.js";
import { startFakeGateway, wrapAnswers, type FakeGateway, type FakeGatewayOptions } from "./openclaw-fake-gateway.js";

let gw: FakeGateway | null = null;
afterEach(async () => {
  await gw?.close();
  gw = null;
});

const cand = (app: string, tier: WireCandidate["tier"] = "balanced", extra: Partial<WireCandidate> = {}): WireCandidate => ({ app, state: "connected", via: "cli_headless", tier, ...extra });
const clientFor = (g: FakeGateway) => new OpenClawClient({ baseUrl: g.url, getToken: async () => g.token, timeoutMs: 2_000 });

function memoryService(g: FakeGateway | null, patch: Record<string, unknown> = {}, logs: string[] = [], deps: Partial<OpenClawServiceDeps> = { warmUpOnStart: false }) {
  let doc: Record<string, unknown> = { openclaw: { enabled: true, useBrain: true, baseUrl: g?.url ?? "http://127.0.0.1:1", ...patch } };
  const secrets = new Map<string, string>(g !== null ? [["provider:openclaw", g.token]] : []);
  const vault: SecretVault = {
    read: async (k) => secrets.get(k) ?? null,
    write: async (k, v) => { secrets.set(k, v); },
    delete: async (k) => secrets.delete(k),
  };
  const service = new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault, log: (_l, m) => logs.push(m), ...deps });
  return { service, getDoc: () => doc, logs };
}

describe("the decision wire", () => {
  it("builds typed Choice questions for the 16 intents, level, time, unclear and the offered applications", () => {
    const args = buildRouteArgs({ request: "fix it", apps: ["opencode", "codex", "codex"] });
    const q = args.questions as Record<string, { type: string; criteria: Record<string, string> }>;
    expect(Object.keys(q)).toEqual(["intent", "level", "time", "unclear", "application"]);
    expect(Object.values(q).every((x) => x.type === "choice")).toBe(true);
    expect(Object.keys(q.intent!.criteria)).toHaveLength(16);
    expect(Object.keys(q.level!.criteria)).toEqual(["easy", "medium", "hard", "none"]);
    expect(Object.keys(q.time!.criteria)).toEqual(["short", "medium", "long", "none"]);
    expect(Object.keys(q.unclear!.criteria)).toEqual(["clear", "ambiguous_request", "conflicting_instructions"]);
    expect(Object.keys(q.application!.criteria)).toEqual(["none", "opencode", "codex"]);
    expect(args.state).toBe("fix it");
  });

  it("leaves out the application question when no application is offered, and offers at most eight", () => {
    const none = buildRouteArgs({ request: "hello", apps: [] });
    expect(Object.keys(none.questions)).toEqual(["intent", "level", "time", "unclear"]);
    const nine = buildRouteArgs({ request: "x", apps: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] });
    const labels = Object.keys((nine.questions as Record<string, { criteria: Record<string, string> }>).application!.criteria);
    expect(labels).toEqual(["none", "a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("parses a route answer that has no application when none was offered", () => {
    const answers = { intent: "conversation", level: "none", time: "none", unclear: "clear" };
    expect(parseRouteFacts(wrapAnswers(answers, "details"), [])).toMatchObject({ intent: "conversation", named_app: null });
  });

  it("leaves out the application question when no application is offered, and offers at most eight", () => {
    const none = buildRouteArgs({ request: "hello", apps: [] });
    expect(Object.keys(none.questions)).toEqual(["intent", "level", "time", "unclear"]);
    const nine = buildRouteArgs({ request: "x", apps: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] });
    const labels = Object.keys((nine.questions as Record<string, { criteria: Record<string, string> }>).application!.criteria);
    expect(labels).toEqual(["none", "a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("parses a route answer that has no application when none was offered", () => {
    const answers = { intent: "conversation", level: "none", time: "none", unclear: "clear" };
    expect(parseRouteFacts(wrapAnswers(answers, "details"), [])).toMatchObject({ intent: "conversation", named_app: null });
  });

  it("parses every documented result shape to the same facts", () => {
    const answers = { intent: "bug_fix", level: "hard", time: "long", unclear: "clear", application: "codex" };
    for (const shape of ["plain", "nested", "content-text", "details"] as const) {
      expect(parseRouteFacts(wrapAnswers(answers, shape), ["codex"])).toEqual({ intent: "bug_fix", level: "hard", duration: "long", unclear: null, named_app: "codex" });
    }
  });

  it("refuses malformed answers instead of guessing", () => {
    const ok = { intent: "bug_fix", level: "easy", time: "short", unclear: "clear", application: "none" };
    const code = (r: unknown) => { try { parseRouteFacts(r, []); return "parsed"; } catch (e) { return (e as DecisionWireError).code; } };
    expect(code(wrapAnswers(ok, "unavailable"))).toBe("unavailable");
    expect(code(wrapAnswers(ok, "details-unavailable"))).toBe("unavailable");
    expect(code(wrapAnswers(ok, "garbage"))).toBe("no_answers");
    expect(code(wrapAnswers({ ...ok, intent: null }, "nested"))).toBe("bad_answer");
    expect(code(wrapAnswers({ ...ok, intent: "write_a_poem" }, "nested"))).toBe("bad_answer");
    expect(() => parseRouteFacts(wrapAnswers({ ...ok, application: "someone-else" }, "nested"), ["codex"])).toThrow(/not offered/);
    expect(() => parseRouteFacts(wrapAnswers({ intent: "bug_fix", level: "easy", time: "short", unclear: "clear" }, "nested"), ["codex"])).toThrow(/application/);
    expect(code({ answers: { intent: { type: "choice", choice: "bug_fix" } } })).toBe("bad_answer");
    expect(code(null)).toBe("no_answers");
  });

  it("keeps the 'unclear' intent consistent with the unclear question", () => {
    const f = parseRouteFacts(wrapAnswers({ intent: "unclear", level: "none", time: "none", unclear: "clear", application: "none" }, "plain"), []);
    expect(f.unclear).toBe("ambiguous_request");
  });
});

describe("openClawDecide through the fake Gateway", () => {
  it("returns the facts and applies the deterministic policy", async () => {
    gw = await startFakeGateway();
    const r = await openClawDecide(clientFor(gw), "fix the failing login test in auth.ts", [cand("opencode", "fast"), cand("codex", "strong")], { limits: { paid: true, direct_edit: true } });
    expect(r.facts).toMatchObject({ intent: "bug_fix", level: "medium", unclear: null, named_app: null });
    expect(r.decision).toMatchObject({ decision: "execute", reason: "best_fit", ranking: [{ app: "codex" }, { app: "opencode" }] });
    const sent = gw.requests.find((x) => x.url === "/tools/invoke")!;
    expect((sent.body as { tool: string }).tool).toBe("decision_evaluate");
    expect(sent.headers.authorization).toBe("Bearer " + gw.token);
  });

  it("honours a named application, and a hard task without a strong model splits", async () => {
    gw = await startFakeGateway();
    const named = await openClawDecide(clientFor(gw), "please use opencode to fix the bug", [cand("codex", "strong"), cand("opencode", "fast")], { limits: {} });
    expect(named.decision).toMatchObject({ reason: "requested_application", ranking: [{ app: "opencode" }, { app: "codex" }] });
    const hard = await openClawDecide(clientFor(gw), "rework the entire module", [cand("opencode", "fast")], { limits: {} });
    expect(hard.decision).toMatchObject({ decision: "split", reason: "large_task_no_strong_model" });
  });

  it("classifies a provider error with the error question", async () => {
    gw = await startFakeGateway();
    const r = await openClawClassifyError(clientFor(gw), { status: 429, text: "Rate limit exceeded", hintGiven: true });
    expect(r).toMatchObject({ class: "rate_limited", action: "wait", wait: "known" });
  });
});

describe("OpenClawService: never blocks a prompt", () => {
  const queue = [{ kind: "direct", key: "groq/x", label: "g", tier: "balanced", score: 1, why: "", model: { providerId: "groq", modelId: "x", label: "x", free: true, local: false, tools: true, contextWindow: 1 } }] as never;
  const rating = { level: "easy", confidence: 0.5, why: [] } as const;

  it("is off by default: no call, no advice", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw, { enabled: false });
    expect(await service.advise({ prompt: "fix the bug", rating, queue })).toBeNull();
    expect(gw.requests).toHaveLength(0);
    const fresh = new OpenClawService({ readUser: () => ({}), writeUser: () => undefined, vault: { read: async () => null, write: async () => 0, delete: async () => false } });
    expect(fresh.settings()).toMatchObject({ enabled: false, useBrain: false, useProvider: false, baseUrl: "http://127.0.0.1:18789", timeoutMs: 4000 });
  });

  it("returns advice with a re-rated level and records the last decision", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw);
    const a = await service.advise({ prompt: "fix the bug in the whole repo", rating, queue });
    expect(a?.rating?.level).toBe("hard");
    expect(a?.note).toMatch(/OpenClaw brain/);
    const st = await service.status();
    expect(st.lastDecision).toMatchObject({ intent: "bug_fix", level: "hard" });
    expect(st.decisions).toBe(1);
    expect(st.tokenConfigured).toBe(true);
    expect(JSON.stringify(st)).not.toContain(gw.token);
  });

  it("falls back to the rules on a timeout, within the deadline", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 2_000 });
    const logs: string[] = [];
    const { service } = memoryService(gw, { timeoutMs: 300 }, logs);
    const t = Date.now();
    const a = await service.advise({ prompt: "fix the bug", rating, queue });
    expect(Date.now() - t).toBeLessThan(1_500);
    expect(a?.rating).toBeUndefined();
    expect(a?.note).toMatch(/rule-based routing used/);
    const st = await service.status();
    expect(st).toMatchObject({ fallbacks: 1 });
    expect(st.lastError?.kind).toBe("timeout");
  });

  it.each([
    ["tool not allowed (404)", { allowedTools: [] }, "not_allowed"],
    ["malformed answers", { shape: "garbage" }, "error"],
    ["unavailable decision model", { shape: "unavailable" }, "error"],
  ] as Array<[string, FakeGatewayOptions, string]>)("falls back and records why: %s", async (_name, opts, kind) => {
    gw = await startFakeGateway(opts);
    const { service } = memoryService(gw);
    const a = await service.advise({ prompt: "fix the bug", rating, queue });
    expect(a?.note).toMatch(/rule-based routing used/);
    expect((await service.status()).lastError?.kind).toBe(kind);
  });

  it("falls back when the Gateway is down or refused (non-loopback address in settings)", async () => {
    const down = memoryService(null);
    expect((await down.service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/rule-based/);
    const remote = memoryService(null, { baseUrl: "http://gateway.example.com:18789" });
    expect((await remote.service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/\(config,/);
  });

  it("never writes the token to a log or to the status", async () => {
    gw = await startFakeGateway({ token: "tok-never-log-me-777", leakInErrors: "tok-never-log-me-777" });
    const logs: string[] = [];
    const { service } = memoryService(gw, {}, logs);
    await service.advise({ prompt: "fix the bug", rating, queue });
    await service.check();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain("tok-never-log-me-777");
    expect(JSON.stringify(await service.status())).not.toContain("tok-never-log-me-777");
  });

  it("check() reports health, models and whether the decision tool answers", async () => {
    gw = await startFakeGateway();
    // Routing only (the default): the Gateway's model list is not asked for, and its absence is not a problem.
    const routingOnly = memoryService(gw);
    const plain = await routingOnly.service.check();
    expect(plain.models).toEqual([]);
    expect(plain.lastError).toBeNull();
    // Used as a model provider: the list is read.
    const { service } = memoryService(gw, { useProvider: true });
    const st = await service.check();
    expect(st.health?.ok).toBe(true);
    expect(st.models).toEqual(["openclaw", "openclaw/default"]);
    expect(st.pluginReachable).toBe(true);
    const blocked = await startFakeGateway({ allowedTools: [] });
    const other = memoryService(blocked);
    expect((await other.service.check()).pluginReachable).toBe(false);
    await blocked.close();
  });
});

describe("OpenClawService: first-call warm-up", () => {
  const queue = [{ kind: "direct", key: "groq/x", label: "g", tier: "balanced", score: 1, why: "", model: { providerId: "groq", modelId: "x", label: "x", free: true, local: false, tools: true, contextWindow: 1 } }] as never;
  const rating = { level: "easy", confidence: 0.5, why: [] } as const;
  const invokes = (g: FakeGateway) => g.requests.filter((r) => r.url === "/tools/invoke");

  it("sends one cheap decision call in the background and records it", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw);
    await service.warmUp();
    expect(invokes(gw)).toHaveLength(1);
    expect((invokes(gw)[0]!.body as { args: { state: string } }).args.state).toBe("hello");
    expect((await service.status()).warmUp).toMatchObject({ state: "ok" });
    await service.warmUp(); // already warm: no second call
    expect(invokes(gw)).toHaveLength(1);
  });

  it("does nothing when the brain is off", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw, { useBrain: false });
    await service.warmUp();
    expect(gw.requests).toHaveLength(0);
    expect((await service.status()).warmUp).toBeNull();
  });

  it("starts by itself after construction", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw, {}, [], {});
    await new Promise((r) => setTimeout(r, 300));
    expect(invokes(gw)).toHaveLength(1);
    expect((await service.status()).warmUp?.state).toBe("ok");
  });

  it("starts when settings are saved with the brain switched on", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw, { enabled: false, useBrain: false }, [], {});
    await new Promise((r) => setTimeout(r, 50));
    expect(gw.requests).toHaveLength(0);
    service.update({ enabled: true, useBrain: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(invokes(gw)).toHaveLength(1);
    expect((await service.status()).warmUp?.state).toBe("ok");
  });

  it("a dead Gateway: the warm-up resolves, never throws, and is only recorded as the warm-up result", async () => {
    const logs: string[] = [];
    // A dead address is retried for minutes on a real machine (the Gateway may still be booting); a test
    // gives the same code path a short budget instead of waiting it out.
    const { service } = memoryService(null, {}, logs, { warmUpOnStart: false, startingMaxMs: 500, startingBackoffMs: 50 });
    // No token means no warm-up at all now (nothing to authorize with); a dead Gateway with a token is the case here.
    await service.setToken("t0123456789");
    await expect(service.warmUp()).resolves.toBeUndefined();
    const st = await service.status();
    expect(st.warmUp).toMatchObject({ state: "failed" });
    expect(st.lastError).toBeNull();
    expect(logs.join("\n")).toMatch(/warm-up (failed|gave up)/);
  });

  it("a port that refuses connections is given up on after the short refusal window, not the whole startup budget", async () => {
    const logs: string[] = [];
    const { service } = memoryService(null, {}, logs, { warmUpOnStart: false, startingMaxMs: 60_000, startingBackoffMs: 20, refusedMaxMs: 150 });
    await service.setToken("t0123456789");
    const t = Date.now();
    await service.warmUp();
    expect(Date.now() - t).toBeLessThan(5_000);
    const w = (await service.status()).warmUp;
    expect(w?.state).toBe("failed");
    expect(w?.error).toMatch(/Nothing is listening/);
    // and the next automatic try waits (5 min back-off) instead of polling again
    const before = logs.length;
    await service.warmUp();
    expect(logs).toHaveLength(before);
  });

  it("without a token the warm-up does nothing at all", async () => {
    const logs: string[] = [];
    const { service } = memoryService(null, {}, logs, { warmUpOnStart: false, startingMaxMs: 100, startingBackoffMs: 20 });
    await expect(service.warmUp()).resolves.toBeUndefined();
    expect((await service.status()).warmUp).toBeNull();
    expect(logs.join("\n")).not.toMatch(/warm-up/);
  });

  it("gives the first real call a longer deadline when the warm-up has not succeeded, then the normal one", async () => {
    // Every call takes 500 ms; the normal deadline is 250 ms; the warm-up (50 ms deadline) fails.
    gw = await startFakeGateway({ invokeDelayMs: 500 });
    const { service } = memoryService(gw, { timeoutMs: 250 }, [], { warmUpOnStart: false, warmUpTimeoutMs: 50, coldStartTimeoutMs: 3_000 });
    await service.warmUp();
    expect((await service.status()).warmUp).toMatchObject({ state: "failed" });
    const first = await service.advise({ prompt: "fix the bug", rating, queue });
    expect(first?.note).toMatch(/OpenClaw brain \(/); // tolerated the cold start
    expect((await service.status()).warmUp?.state).toBe("ok");
    // warm now: the normal 250 ms deadline applies again, so a 500 ms answer falls back
    const second = await service.advise({ prompt: "fix the bug", rating, queue });
    expect(second?.note).toMatch(/rule-based routing used/);
  });

  it("the longer deadline is used once: a still-cold worker costs one long wait, not one per prompt", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 900 });
    const { service } = memoryService(gw, { timeoutMs: 250 }, [], { warmUpOnStart: false, warmUpTimeoutMs: 50, coldStartTimeoutMs: 450 });
    await service.warmUp();
    const t1 = Date.now();
    expect((await service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/rule-based/);
    const d1 = Date.now() - t1;
    const t2 = Date.now();
    expect((await service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/rule-based/);
    const d2 = Date.now() - t2;
    expect(d1).toBeGreaterThanOrEqual(400);
    expect(d2).toBeLessThan(400);
  });

  it("with no warm-up sent, the normal deadline applies", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 1_000 });
    const { service } = memoryService(gw, { timeoutMs: 250 });
    const t = Date.now();
    expect((await service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/rule-based/);
    expect(Date.now() - t).toBeLessThan(800);
  });
});

describe("OpenClawService: the Gateway agent is still starting (HTTP 400 startup inspection)", () => {
  const queue = [{ kind: "direct", key: "groq/x", label: "g", tier: "balanced", score: 1, why: "", model: { providerId: "groq", modelId: "x", label: "x", free: true, local: false, tools: true, contextWindow: 1 } }] as never;
  const rating = { level: "easy", confidence: 0.5, why: [] } as const;
  const invokes = (g: FakeGateway) => g.requests.filter((r) => r.url === "/tools/invoke");

  it("polls with backoff, reports `starting` (not `failed`), then `ok` once the Gateway answers", async () => {
    gw = await startFakeGateway({ startingForMs: 700 });
    const logs: string[] = [];
    const { service } = memoryService(gw, {}, logs, { warmUpOnStart: false, startingBackoffMs: 100, startingMaxMs: 10_000 });
    const done = service.warmUp();
    await new Promise((r) => setTimeout(r, 250));
    const mid = (await service.status()).warmUp;
    expect(mid?.state).toBe("starting");
    expect(mid?.attempts).toBeGreaterThanOrEqual(1);
    expect(mid?.error).toMatch(/startup inspection/);
    await done;
    const end = (await service.status()).warmUp;
    expect(end?.state).toBe("ok");
    expect(invokes(gw).length).toBeGreaterThan(2);
    expect(logs.filter((l) => /still starting/.test(l))).toHaveLength(1);
  });

  it("a prompt routed while it is starting falls back to the rules at once, with a note, and sends no call", async () => {
    gw = await startFakeGateway({ startingForMs: 800 });
    const { service } = memoryService(gw, {}, [], { warmUpOnStart: false, startingBackoffMs: 200, startingMaxMs: 10_000 });
    const done = service.warmUp();
    await new Promise((r) => setTimeout(r, 100));
    const before = invokes(gw).length;
    const t = Date.now();
    const advice = await service.advise({ prompt: "fix the bug", rating, queue });
    expect(Date.now() - t).toBeLessThan(100);
    expect(advice?.note).toMatch(/still starting/);
    expect(advice?.note).toMatch(/rule-based/);
    expect(invokes(gw).length).toBe(before);
    const st = await service.status();
    expect(st.fallbacks).toBe(1);
    expect(st.lastError).toBeNull();
    await done;
    expect((await service.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/OpenClaw brain \(/);
  });

  it("gives up after the maximum wait and reports `failed`", async () => {
    gw = await startFakeGateway({ startingForMs: 60_000 });
    const { service } = memoryService(gw, {}, [], { warmUpOnStart: false, startingBackoffMs: 50, startingMaxMs: 400 });
    await service.warmUp();
    const w = (await service.status()).warmUp;
    expect(w?.state).toBe("failed");
    expect(w?.error).toMatch(/still starting/);
  });

  it("any other HTTP 400 is a failure at once, not a wait", async () => {
    const { createServer } = await import("node:http");
    const srv = createServer((_q, r) => { r.writeHead(400, { "content-type": "application/json" }); r.end(JSON.stringify({ error: { message: "bad arguments" } })); });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const port = (srv.address() as { port: number }).port;
    try {
      const { service } = memoryService(null, { baseUrl: "http://127.0.0.1:" + port }, [], { warmUpOnStart: false, startingBackoffMs: 50 });
      service.update({ baseUrl: "http://127.0.0.1:" + port }, { warm: false });
      await service.setToken("t0123456789");
      await service.warmUp();
      expect((await service.status()).warmUp?.state).toBe("failed");
    } finally {
      srv.closeAllConnections();
      await new Promise((res) => srv.close(res));
    }
  });

  it("a first prompt that meets the startup error (no warm-up sent) falls back at once and starts polling", async () => {
    gw = await startFakeGateway({ startingForMs: 600 });
    const { service } = memoryService(gw, {}, [], { startingBackoffMs: 100, startingMaxMs: 10_000, warmUpOnStart: true });
    // construction already schedules a warm-up; wait for it to be polling, then a prompt must not wait
    await new Promise((r) => setTimeout(r, 150));
    const t = Date.now();
    expect((await service.advise({ prompt: "x", rating, queue }))?.note).toMatch(/still starting/);
    expect(Date.now() - t).toBeLessThan(100);
    await new Promise((r) => setTimeout(r, 900));
    expect((await service.status()).warmUp?.state).toBe("ok");
  });
});

describe("OpenClaw settings persistence", () => {
  it("saves partial updates, keeps the rest, and rejects a bad address without saving it", () => {
    const { service, getDoc } = memoryService(null, {});
    service.update({ useProvider: true, timeoutMs: 1500, providerCost: "free" });
    expect(service.settings()).toMatchObject({ enabled: true, useBrain: true, useProvider: true, timeoutMs: 1500, providerCost: "free" });
    expect((getDoc().openclaw as { useProvider: boolean }).useProvider).toBe(true);
    expect(() => service.update({ baseUrl: "http://gateway.example.com:1" })).toThrow(/not on this machine/);
    expect(service.settings().baseUrl).toBe("http://127.0.0.1:1");
    service.update({ baseUrl: "http://gateway.example.com:1", allowRemote: true });
    expect(service.settings().baseUrl).toBe("http://gateway.example.com:1");
    // the token is never part of the settings document
    expect(JSON.stringify(getDoc())).not.toMatch(/token/i);
  });
});

describe("the brain inside the real ModelRouter", () => {
  const m = (agentId: string): Listed => ({ agentId, modelId: "default", label: agentId, access: "login", tier: tierOf("default"), quotaGroup: agentId + ":default", contextWindow: null, tools: true, reasoning: null, released: null });
  const AGENTS: FoundCliAgent[] = ["codex", "opencode"].map((id) => ({ id, name: id, path: "x", acp: false, ready: true }));
  const user = (text: string): CanonicalMessage => ({ id: "u", role: "user", blocks: [{ kind: "text", text }] });

  async function build(service: OpenClawService) {
    const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [m(id)] });
    pool.setBudget({ autoVerify: false });
    await pool.refresh(["codex", "opencode"]);
    const router = new Router(pool, { agents: async () => AGENTS });
    const calls: string[] = [];
    const mr = new ModelRouter(router);
    const way = { args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS" as const, model: null, id: "proved" };
    mr.setConnections({ wayFor: () => way, markUnavailable: () => undefined } as never);
    mr.setCliRunner(async function* (req: RunRequest): AsyncGenerator<Chunk> {
      calls.push(req.agentId);
      yield { type: "text", text: "ok from " + req.agentId };
      yield { type: "exit", code: 0, stderr: "" };
    });
    mr.setBrain((input) => service.advise(input));
    const state: RouteState = { key: "k", current: null, queue: [], rating: null, resolve: async () => { throw new Error("no direct models"); } };
    const run = async (text: string) => {
      const events: Array<{ type: string; text?: string }> = [];
      for await (const e of mr.stream(state, { model: "x", messages: [user(text)], tools: [] } as never, "C:/work", new AbortController().signal)) events.push(e as { type: string; text?: string });
      return events;
    };
    return { run, state, calls };
  }

  it("uses the brain's note and the application the user named", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw);
    const { run, calls, state } = await build(service);
    const events = await run("implement a csv parser, please use opencode");
    expect(state.rating?.level).toBeDefined();
    expect(calls[0]).toBe("opencode");
    expect(events.some((e) => e.type === "thinking-delta" && /OpenClaw brain \(\d+ ms\): feature_development/.test(e.text ?? ""))).toBe(true);
  });

  it("re-rates by the brain's level when it differs from the rules", async () => {
    gw = await startFakeGateway();
    const { service } = memoryService(gw);
    const { run, state } = await build(service);
    await run("fix the bug in the entire codebase");
    expect(state.rating?.level).toBe("hard");
    expect(state.rating?.why.join()).toMatch(/OpenClaw brain/);
  });

  it("a dead or slow Gateway never blocks the prompt: the rules answer, and the reason is shown", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 2_000 });
    const { service } = memoryService(gw, { timeoutMs: 300 });
    const { run, calls, state } = await build(service);
    const t = Date.now();
    const events = await run("implement a csv parser");
    expect(Date.now() - t).toBeLessThan(1_800);
    expect(calls.length).toBe(1);
    expect(state.rating?.level).toBeDefined();
    expect(events.some((e) => e.type === "thinking-delta" && /rule-based routing used/.test(e.text ?? ""))).toBe(true);
    expect(events.some((e) => e.type === "text-delta" && /ok from/.test(e.text ?? ""))).toBe(true);
  });
});
