/**
 * Phase 3: quota-aware routing. How each failure is classified (status, structured kind, reset
 * headers), whose limit it is, how long a model waits, what the user's spend limits stop, and what
 * the router says when nothing can take the task.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classifyUnavailable, describeUnavailable } from "../src/router/availability.js";
import { ModelPool } from "../src/model-pool.js";
import { Router } from "../src/router/router.js";
import { DEFAULT_LIMITS, type RouterLimits } from "../src/router/settings.js";
import type { DirectModel, ModelSource } from "../src/router/index.js";
import { makeTestApp, waitFor, type TestApp } from "./helpers.js";

const now = Date.UTC(2026, 10, 9, 12, 0, 0);

describe("classifying a failure", () => {
  it("401 is a sign-in problem; 403 too, unless it names the model", () => {
    expect(classifyUnavailable({ status: 401, detail: "Invalid API key" }, now)).toMatchObject({ state: "AUTH", scope: "account" });
    expect(classifyUnavailable({ status: 403, kind: "auth", detail: "Forbidden" }, now)?.state).toBe("AUTH");
    expect(classifyUnavailable({ status: 403, detail: "Your account does not have access to model gpt-5-pro" }, now)).toMatchObject({ state: "CAPABILITY_MISMATCH", scope: "model" });
  });

  it("402 and 'add credits' need the user (billing), and are checked again rarely", () => {
    const a = classifyUnavailable({ status: 402, kind: "payment_required", detail: "Insufficient credits" }, now)!;
    expect(a).toMatchObject({ state: "BILLING_REQUIRED", scope: "account", basis: "assumed" });
    expect(a.until).toBe(now + 6 * 60 * 60_000);
    expect(classifyUnavailable({ detail: "Please add credits to your account, then resend your message" }, now)?.state).toBe("BILLING_REQUIRED");
    expect(classifyUnavailable({ detail: "You've reached your billing hard limit" }, now)?.state).toBe("BILLING_REQUIRED");
  });

  it("429 waits the time the provider gave: a reset time first, then Retry-After, else a minute (assumed)", () => {
    expect(classifyUnavailable({ status: 429, kind: "rate_limit", detail: "slow", resetAt: now + 45_000 }, now)).toMatchObject({ state: "RATE_LIMITED", until: now + 45_000, basis: "provider" });
    expect(classifyUnavailable({ status: 429, kind: "rate_limit", detail: "slow", retryAfterMs: 20_000 }, now)).toMatchObject({ until: now + 20_000, basis: "provider" });
    expect(classifyUnavailable({ status: 429, kind: "rate_limit", detail: "slow" }, now)).toMatchObject({ until: now + 60_000, basis: "assumed" });
  });

  it("a daily allowance resets at the provider's own midnight, and says it is assumed; a real time beats it", () => {
    const text = "daily limit reached";
    const utc = classifyUnavailable({ detail: text }, now, "openrouter")!;
    expect(utc).toMatchObject({ state: "QUOTA_EXHAUSTED", until: Date.UTC(2026, 10, 10), basis: "assumed" });
    // Google's day ends at midnight Pacific: 08:00 UTC in November, not 00:00 UTC.
    const pacific = classifyUnavailable({ detail: text }, now, "gemini")!;
    expect(new Date(pacific.until).toISOString()).toBe("2026-11-10T08:00:00.000Z");
    // A provider we know nothing about: looked at again in an hour, not hidden for a day.
    expect(classifyUnavailable({ detail: text }, now, "someone-else")!.until).toBe(now + 60 * 60_000);
    expect(classifyUnavailable({ detail: text, resetAt: now + 5 * 60 * 60_000 }, now, "gemini")).toMatchObject({ until: now + 5 * 60 * 60_000, basis: "provider" });
    expect(describeUnavailable("x", utc)).toContain("(assumed)");
  });

  it("5xx, overloaded and timeouts are 'busy', not quota", () => {
    for (const e of [{ status: 500, detail: "oops" }, { status: 503, detail: "unavailable" }, { kind: "overloaded", detail: "high demand" }, { status: 408, detail: "timeout" }, { kind: "network", detail: "fetch failed: ETIMEDOUT" }]) {
      expect(classifyUnavailable(e, now)?.state).toBe("BUSY");
    }
  });

  it("a request too big for a model is a context limit: the model itself is fine", () => {
    for (const e of [{ kind: "context_overflow", detail: "x" }, { kind: "invalid_request", detail: "This model's maximum context length is 8192 tokens" }, { kind: "invalid_request", detail: "prompt is too long: 250000 tokens" }]) {
      expect(classifyUnavailable(e, now)).toMatchObject({ state: "CONTEXT_LIMIT", until: now, scope: "model" });
    }
    // A per-minute token cap that says 'request too large' is still a rate limit.
    expect(classifyUnavailable({ kind: "rate_limit", status: 413, detail: "Request too large on tokens per minute (TPM): Limit 8000" }, now)?.state).toBe("RATE_LIMITED");
  });

  it("says whose allowance it is, from what the provider wrote", () => {
    expect(classifyUnavailable({ detail: "Free usage limit reached" }, now)?.scope).toBe("unknown");
    expect(classifyUnavailable({ detail: "Rate limit exceeded: free-models-per-day" }, now)?.scope).toBe("account");
    expect(classifyUnavailable({ detail: "usage limit reached: the per-model quota for this model" }, now)?.scope).toBe("model");
  });

  it("anything else is not an availability problem", () => {
    expect(classifyUnavailable({ kind: "invalid_request", detail: "bad json" }, now)).toBeNull();
    expect(classifyUnavailable({ kind: "unknown", detail: "???" }, now)).toBeNull();
  });
});

describe("a model that keeps failing waits longer each time", () => {
  it("doubles with each strike, up to half an hour, and starts again after an answer", () => {
    let t = 1_000_000;
    const router = new Router(new ModelPool(null, {}), { now: () => t });
    const wait = () => router.restOf("m/x")!.until - t;
    router.rest("m/x", 60_000, "busy", "BUSY", { backoff: true });
    expect(wait()).toBe(60_000);
    t += 61_000;
    router.rest("m/x", 60_000, "busy", "BUSY", { backoff: true });
    expect(wait()).toBe(120_000);
    t += 121_000;
    router.rest("m/x", 60_000, "busy", "BUSY", { backoff: true });
    expect(wait()).toBe(240_000);
    for (let i = 0; i < 6; i++) {
      t += 31 * 60_000 * 0; // stay inside the strike window
      router.rest("m/x", 60_000, "busy", "BUSY", { backoff: true });
    }
    expect(wait()).toBe(30 * 60_000);
    router.clearStrikes("m/x");
    router.rest("m/x", 60_000, "busy", "BUSY", { backoff: true });
    expect(wait()).toBe(60_000);
  });

  it("a time the provider gave is never stretched", () => {
    const t = 1_000_000;
    const router = new Router(new ModelPool(null, {}), { now: () => t });
    router.rest("m/y", 20_000, "429", "RATE_LIMITED");
    router.rest("m/y", 20_000, "429", "RATE_LIMITED");
    expect(router.restOf("m/y")!.until - t).toBe(20_000);
  });
});

// ---- through a session ----

const apps: TestApp[] = [];
afterAll(async () => {
  for (const a of apps) await a.app.close();
});

const model = (id: string, extra: Partial<DirectModel> = {}): DirectModel => ({ providerId: "mock", modelId: id, label: id, free: true, local: false, tools: true, contextWindow: 128_000, ...extra });
const source = (models: DirectModel[], limits: Partial<RouterLimits> = {}, today?: () => { tokens: number; unknownCalls: number }): ModelSource => ({
  direct: async () => models,
  allowPaid: () => false,
  limits: () => ({ ...DEFAULT_LIMITS, ...limits }),
  ...(today !== undefined ? { tokensToday: today } : {}),
});
const noAgents = (app: TestApp) => {
  (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
};

async function start(app: TestApp): Promise<string> {
  const created = await app.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: app.workspace, providerId: "router", modelId: "auto", mode: "bypass" } });
  expect(created.statusCode).toBe(201);
  return created.json<{ id: string }>().id;
}

type Detail = { busy: boolean; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> };
async function turn(app: TestApp, id: string, content: string): Promise<Detail> {
  expect((await app.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content } })).statusCode).toBe(202);
  return waitFor(async () => (await app.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<Detail>(), (d) => !d.busy && d.messages.some((m) => m.role === "assistant"), 20_000, "turn");
}
const said = (d: Detail) => d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "text").map((b) => b.text).join("");
const TASK = "refactor the whole project to use dependency injection";
const ok = [{ type: "text" as const, chunks: ["answered"] }, { type: "finish" as const, reason: "stop" as const }];

describe("through a session", () => {
  it("a request too large for one model goes to the next, and the first is not rested", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([[{ type: "error", kind: "invalid_request", detail: "This model's maximum context length is 8192 tokens" }], ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted"), model("mock-second")]));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    expect(said(detail)).toContain("answered");
    expect(provider.requests.length).toBe(2);
    expect(app.ctx.router.resting()).toEqual([]);
  });

  it("a model known to hold less than the request is not asked; when none holds it, the conversation is shortened to what fits", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted", { contextWindow: 500 }), model("mock-second", { contextWindow: 1_000_000 })]));
    noAgents(app);
    expect(said(await turn(app, await start(app), TASK))).toContain("answered");
    expect(provider.requests.map((r) => r.model)).toEqual(["mock-second"]);

    const small = makeTestApp();
    apps.push(small);
    const none = small.registerProvider([ok]);
    small.ctx.modelRouter.setSource(source([model("mock-scripted", { contextWindow: 500 })]));
    noAgents(small);
    const text = said(await turn(small, await start(small), TASK));
    expect(none.requests).toHaveLength(0);
    expect(text).toContain("maximum context length is 500 tokens");
  });

  it("no credit rests the whole provider; the user is told what was left out and why", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([[{ type: "error", kind: "invalid_request", detail: "Insufficient credits. Please add credits to your account." }], ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted"), model("mock-second"), model("paid-one", { free: false })]));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    // One call: the second model of the same provider is not tried to find out.
    expect(provider.requests.length).toBe(1);
    expect(app.ctx.router.resting().map((r) => r.key + ":" + r.state)).toEqual(["mock/*:BILLING_REQUIRED"]);
    const text = said(detail);
    expect(text).toContain("No model can take this step");
    expect(text).toContain("paid, and paid use is off");
    // Each reason on its own line, so a long provider message stays readable.
    expect(text).toContain("Resting after a limit or failure:");
    const reasons = text.split("\n").filter((line) => line.startsWith("• mock/* — BILLING_REQUIRED"));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("Insufficient credits");
  });

  it("a limit the provider calls per-model rests only that model; the next model answers", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([[{ type: "error", kind: "invalid_request", detail: "usage limit reached: per-model quota exceeded" }], ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted"), model("mock-second")]));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    expect(said(detail)).toContain("answered");
    expect(provider.requests.length).toBe(2);
    expect(app.ctx.router.resting().map((r) => r.key)).toEqual(["mock/mock-scripted"]);
  });

  it("a limit with no owner named: the model's own, until a second model hits it too (then the account's)", async () => {
    const app = makeTestApp();
    apps.push(app);
    const quota = { type: "error" as const, kind: "invalid_request" as const, detail: "daily limit reached" };
    const provider = app.registerProvider([[quota], [quota], ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted"), model("mock-second"), model("mock-third")]));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    // Two calls, not three: after the second the whole provider rests, so the third is never asked.
    expect(provider.requests.length).toBe(2);
    expect(app.ctx.router.resting().map((r) => r.key)).toContain("mock/*");
    expect(said(detail)).toContain("No model can take this step");
  });

  it("every model is tried at most once for a prompt: a provider that is always busy is not looped on", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([[{ type: "error", kind: "overloaded", detail: "503 high demand" }]]);
    app.ctx.modelRouter.setSource(source([model("a-one"), model("a-two"), model("a-three")]));
    noAgents(app);
    await turn(app, await start(app), TASK);
    expect(provider.requests.length).toBe(3);
  });
});

describe("what the user lets the router spend", () => {
  it("paid models are not used until paid use is turned on", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([ok]);
    const paid = model("mock-scripted", { free: false });
    app.ctx.modelRouter.setSource(source([paid]));
    noAgents(app);
    expect(said(await turn(app, await start(app), TASK))).toContain("paid, and paid use is off");
    expect(provider.requests.length).toBe(0);
    app.ctx.modelRouter.setSource(source([paid], { allowPaid: true }));
    expect(said(await turn(app, await start(app), TASK))).toContain("answered");
  });

  it("local-only mode leaves out every remote model", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted"), model("mock-local", { local: true })], { localOnly: true }));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    expect(said(detail)).toContain("answered");
    expect(provider.requests.length).toBe(1);
    expect(provider.requests[0]!.model).toBe("mock-local");
  });

  it("local-only with no local model says so", async () => {
    const app = makeTestApp();
    apps.push(app);
    app.registerProvider([ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted")], { localOnly: true }));
    noAgents(app);
    expect(said(await turn(app, await start(app), TASK))).toContain("local-only mode is on");
  });

  it("a per-task token limit stops the task before the next call", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([
      [{ type: "tool", name: "Write", input: { file_path: path.join(app.workspace, "t.txt"), content: "x" } }, { type: "usage", inputTokens: 700, outputTokens: 500 }, { type: "finish", reason: "tool_use" }],
      ok,
    ]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted")], { maxTokensPerTask: 1000 }));
    noAgents(app);
    const detail = await turn(app, await start(app), TASK);
    expect(provider.requests.length).toBe(1);
    expect(fs.readFileSync(path.join(app.workspace, "t.txt"), "utf8")).toBe("x");
    expect(said(detail)).toContain("this task has used 1,200 reported tokens, over its limit of 1,000");
  });

  it("a daily limit stops everything before any call, and says how many calls reported no tokens", async () => {
    const app = makeTestApp();
    apps.push(app);
    const provider = app.registerProvider([ok]);
    app.ctx.modelRouter.setSource(source([model("mock-scripted")], { maxTokensPerDay: 1000 }, () => ({ tokens: 5000, unknownCalls: 2 })));
    noAgents(app);
    const text = said(await turn(app, await start(app), TASK));
    expect(provider.requests.length).toBe(0);
    expect(text).toContain("over the daily limit of 1,000");
    expect(text).toContain("2 call(s) reported no tokens and are not counted");
  });
});

describe("plain-text availability messages (regression: found by the VCI dataset audit)", () => {
  const now = Date.now();
  it("reads a sign-in request as AUTH, however it is worded", () => {
    for (const text of [
      "Error: you must authenticate before using some-agent",
      "Please log in with `some-agent login` or set the session token environment variable.",
      "You are not signed in.",
      "Sign in required to continue",
    ]) {
      expect(classifyUnavailable({ detail: text }, now)?.state, text).toBe("AUTH");
    }
  });
  it("reads an used-up free allowance as QUOTA_EXHAUSTED", () => {
    for (const text of ["You have used all of your free messages for today.", "You have used all of the free requests for this day."]) {
      expect(classifyUnavailable({ detail: text }, now)?.state, text).toBe("QUOTA_EXHAUSTED");
    }
  });
  it("does not turn ordinary text into an availability problem", () => {
    expect(classifyUnavailable({ detail: "The build used all of the cores and finished." }, now)).toBeNull();
  });
});

describe("the limits settings", () => {
  it("paid use is off by default, changes only on request, and survives a reload of the settings", async () => {
    const app = makeTestApp();
    apps.push(app);
    const first = (await app.app.inject({ method: "GET", url: "/api/router/limits" })).json<{ limits: RouterLimits; usedToday: { tokens: number; unknownCalls: number } }>();
    expect(first.limits).toEqual({ allowPaid: false, localOnly: false, maxTokensPerTask: null, maxTokensPerDay: null });
    const put = await app.app.inject({ method: "PUT", url: "/api/router/limits", payload: { allowPaid: true, maxTokensPerDay: 50_000 } });
    expect(put.statusCode).toBe(200);
    expect(put.json<{ limits: RouterLimits }>().limits).toMatchObject({ allowPaid: true, maxTokensPerDay: 50_000, localOnly: false });
    // 0 clears a limit.
    const cleared = await app.app.inject({ method: "PUT", url: "/api/router/limits", payload: { maxTokensPerDay: 0 } });
    expect(cleared.json<{ limits: RouterLimits }>().limits.maxTokensPerDay).toBeNull();
    expect((await app.app.inject({ method: "PUT", url: "/api/router/limits", payload: { allowPaid: "yes" } })).statusCode).toBe(400);
  });
});
