/**
 * Phase 8 B + Phase 9 D/E with simulated quota fixtures (no real quota, no real app):
 * minimum-quality selection, quota scopes and fit, usage ledger windows, three-tier fallback and downgrade policy,
 * continuity payload.
 */
import { describe, expect, it } from "vitest";
import { analyzeTask } from "../src/router/task-analysis.js";
import { selectForTask, type RankedCandidate } from "../src/router/ranking.js";
import type { Level } from "../src/router/levels.js";
import { QuotaLedger, checkFit, emptySnapshot, estimateUsage, restKeyFor, scopeOfFailure, type QuotaSnapshot } from "../src/router/quota-policy.js";
import { buildContinuity, planFallback, renderContinuity, type FallbackCandidate } from "../src/router/fallback.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 22, 9, 0, 0);

function rc(key: string, level: Level, extra: { rest?: boolean; windowMin?: number | null; basis?: "benchmark" | "estimate" } = {}): RankedCandidate {
  return { rank: 1, key, label: key, kind: "cli-text", score: 50, tier: "balanced", level, why: "", explain: { level, levelBasis: extra.basis ?? "benchmark", fit: 0, windowMin: extra.windowMin ?? null, rest: extra.rest === true ? { until: T0 + 10 * MIN, reason: "limit" } : null, reliability: null, cost: "login", mode: "native", reasonsForBridge: [], model: null, effort: null, unmeasured: false, reasons: [] } } as RankedCandidate;
}

describe("selection against the task's minimum quality", () => {
  const hard = analyzeTask("Redesign the authentication architecture across the whole codebase, fix the race condition and migrate the database for production");
  const easy = analyzeTask("Fix the typo in README.md");

  it("never routes hard work to a weak model just because it is available", () => {
    const sel = selectForTask([rc("weak/a", "low"), rc("mid/a", "medium")], { analysis: hard });
    expect(sel.chosen).toBeNull();
    expect(sel.needsApproval).toBe(true);
    expect(sel.bestBelowMinimum?.key).toBe("mid/a");
    expect(sel.message).toMatch(/No available candidate meets the minimum level/);
    expect(sel.rows.every((r) => r.status === "below-minimum")).toBe(true);
  });

  it("does not waste a powerful model on trivial work when an adequate one exists", () => {
    const sel = selectForTask([rc("big/a", "extra"), rc("small/a", "low")], { analysis: easy });
    expect(sel.chosen?.key).toBe("small/a");
    expect(sel.order.map((c) => c.key)).toEqual(["small/a", "big/a"]);
    expect(sel.rows.find((r) => r.key === "big/a")?.notes.join(" ")).toMatch(/more powerful than this task needs/);
  });

  it("still uses the powerful one on trivial work when it is the only adequate one, and says so", () => {
    const sel = selectForTask([rc("big/a", "extra")], { analysis: easy });
    expect(sel.chosen?.key).toBe("big/a");
    expect(sel.message).toMatch(/no closer level/);
  });

  it("resting candidates and used-up windows are never chosen", () => {
    const sel = selectForTask([rc("a/x", "high", { rest: true }), rc("b/x", "high", { windowMin: 0 }), rc("c/x", "high")], { analysis: analyzeTask("implement a parser for src/a.ts, src/b.ts and src/c.ts and write tests") });
    expect(sel.chosen?.key).toBe("c/x");
    expect(sel.rows.find((r) => r.key === "a/x")?.status).toBe("resting");
  });

  it("says plainly when nothing at all is available", () => {
    expect(selectForTask([], { analysis: hard }).message).toMatch(/No candidate is available/);
    expect(selectForTask([rc("a/x", "extra", { rest: true })], { analysis: hard }).chosen).toBeNull();
  });

  it("flags an estimated level on hard work and a short window", () => {
    const sel = selectForTask([rc("a/x", "high", { basis: "estimate", windowMin: 3 })], { analysis: hard, estimatedMinutes: 40 });
    expect(sel.rows[0]!.notes.join(" ")).toMatch(/estimate/);
    expect(sel.rows[0]!.notes.join(" ")).toMatch(/window has 3 min/);
  });
});

describe("quota scopes: not every limit is a model quota", () => {
  it("a session that ended needs a new session and rests nothing", () => {
    const f = scopeOfFailure({ detail: "Your session has expired, please log in" });
    expect(f.scope).toBe("session");
    expect(restKeyFor(f, { appId: "app", modelKey: "app/m" })).toBeNull();
  });

  it("billing and auth rest the whole provider; a model-specific limit rests only the model", () => {
    expect(restKeyFor(scopeOfFailure({ state: "BILLING_REQUIRED", detail: "add credits" }), { appId: "p", modelKey: "p/m" })).toBe("p/*");
    expect(scopeOfFailure({ state: "AUTH", detail: "invalid api key" }).scope).toBe("api-key");
    const m = scopeOfFailure({ state: "QUOTA_EXHAUSTED", detail: "per-model daily limit reached for this model" });
    expect(m.scope).toBe("model");
    expect(restKeyFor(m, { appId: "p", modelKey: "p/m" })).toBe("p/m");
  });

  it("an unnamed owner is the application's (conservative), a context limit rests nothing", () => {
    expect(scopeOfFailure({ state: "QUOTA_EXHAUSTED", detail: "usage limit reached" }).scope).toBe("application");
    expect(scopeOfFailure({ state: "CONTEXT_LIMIT", detail: "too long" }).rests).toBe("none");
  });
});

describe("pre-start fit check", () => {
  const est = estimateUsage("medium");
  const snap = (p: Partial<QuotaSnapshot>): QuotaSnapshot => ({ ...emptySnapshot("application", "app", T0), evidence: "provider-header", ...p });

  it("no figure known: unknown, never yes (conservative policy)", () => {
    const r = checkFit([snap({ evidence: "none" })], est, T0);
    expect(r.fit).toBe("unknown");
    expect(r.warnings.join(" ")).toMatch(/conservative/);
    expect(checkFit([], est, T0).fit).toBe("unknown");
  });

  it("used-up, too few requests, too few tokens and an expired session each block", () => {
    expect(checkFit([snap({ exhausted: true, resetAt: T0 + 30 * MIN })], est, T0)).toMatchObject({ fit: "no", retryAt: T0 + 30 * MIN });
    expect(checkFit([snap({ remainingRequests: 3 })], est, T0).fit).toBe("no");
    expect(checkFit([snap({ remainingTokens: 100 })], est, T0).fit).toBe("no");
    expect(checkFit([snap({ sessionExpiresAt: T0 - 1 })], est, T0).fit).toBe("no");
    expect(checkFit([snap({ concurrent: { active: 2, max: 2 } })], est, T0).fit).toBe("no");
  });

  it("enough left fits; close to the estimate warns", () => {
    expect(checkFit([snap({ remainingRequests: 100, remainingTokens: 1_000_000 })], est, T0).fit).toBe("yes");
    expect(checkFit([snap({ remainingRequests: 9 })], est, T0).warnings.join(" ")).toMatch(/close to the estimate/);
  });

  it("a one-hour window: fits with margin, blocks near its end, warns and sets a checkpoint when shorter than the task", () => {
    const w = (started: number) => snap({ windowMinutes: 60, windowStartedAt: started });
    expect(checkFit([w(T0)], est, T0).fit).toBe("yes");
    expect(checkFit([w(T0 - 58 * MIN)], est, T0).fit).toBe("no");
    const short = checkFit([w(T0 - 50 * MIN)], est, T0);
    expect(short.fit).toBe("yes");
    expect(short.checkpointBy).toBe(T0 + 10 * MIN - 3 * MIN);
    expect(checkFit([w(T0 - 50 * MIN)], est, T0, { canCheckpoint: false }).fit).toBe("no");
  });

  it("a session ending before the task completes asks for a checkpoint", () => {
    const r = checkFit([snap({ sessionExpiresAt: T0 + 6 * MIN })], est, T0);
    expect(r.checkpointBy).toBe(T0 + 3 * MIN);
  });

  it("a stale snapshot (its reset has passed) does not block", () => {
    expect(checkFit([snap({ exhausted: true, resetAt: T0 - MIN })], est, T0).blockers).toEqual([]);
  });

  it("estimates are labelled assumed unless the caller gave them", () => {
    expect(estimateUsage("high").basis).toBe("assumed");
    expect(estimateUsage("high", { minutes: 5 })).toMatchObject({ minutes: 5, basis: "caller" });
  });
});

describe("usage ledger with one-hour windows, request exhaustion and reset", () => {
  it("counts usage inside the window against the stated limit; no stated limit means no figure", () => {
    const l = new QuotaLedger();
    l.record("application", "app", T0, { requests: 1, tokens: 1000 });
    expect(l.snapshot("application", "app", T0 + MIN).remainingRequests).toBeNull();
    l.setLimit({ scope: "application", subject: "app", maxRequests: 5, windowMinutes: 60, evidence: "app-reported" });
    expect(l.snapshot("application", "app", T0 + MIN)).toMatchObject({ remainingRequests: 4, evidence: "app-reported", windowStartedAt: T0, resetAt: T0 + 60 * MIN });
  });

  it("request exhaustion marks the snapshot used up, and the window reset frees it", () => {
    const l = new QuotaLedger();
    l.setLimit({ scope: "application", subject: "app", maxRequests: 3, windowMinutes: 60, evidence: "provider-header" });
    for (let i = 0; i < 3; i++) l.record("application", "app", T0 + i * MIN, { requests: 1 });
    expect(l.snapshot("application", "app", T0 + 5 * MIN)).toMatchObject({ exhausted: true, remainingRequests: 0 });
    // After the hour the first event leaves the window: a fresh window.
    const later = l.snapshot("application", "app", T0 + 61 * MIN);
    expect(later.exhausted).toBe(false);
    expect(later.remainingRequests).toBe(3);
  });

  it("an app-reported exhaustion holds until its reset time, then clears", () => {
    const l = new QuotaLedger();
    l.markExhausted("provider", "p", T0, T0 + 30 * MIN);
    expect(l.snapshot("provider", "p", T0 + 10 * MIN)).toMatchObject({ exhausted: true, resetAt: T0 + 30 * MIN });
    expect(l.snapshot("provider", "p", T0 + 31 * MIN).exhausted).toBe(false);
  });

  it("concurrent sessions are counted against the stated maximum", () => {
    const l = new QuotaLedger();
    l.setLimit({ scope: "account", subject: "acct", maxConcurrent: 1, evidence: "app-reported" });
    l.sessionOpened("account", "acct", "s1");
    expect(checkFit([l.snapshot("account", "acct", T0)], estimateUsage("low"), T0).fit).toBe("no");
    l.sessionClosed("account", "acct", "s1");
    expect(checkFit([l.snapshot("account", "acct", T0)], estimateUsage("low"), T0).fit).toBe("yes");
  });
});

describe("fallback: three tiers, same level first, downgrade policy", () => {
  const cand = (key: string, appId: string, providerId: string, level: Level, extra: Partial<FallbackCandidate> = {}): FallbackCandidate => ({ key, appId, providerId, modelId: key.split("/")[1] ?? null, level, available: true, ...extra });
  const failedModel = { appId: "A", providerId: "pa", modelId: "m1", level: "high" as Level, scope: "model" as const, reason: "model unavailable" };
  const mediumTask = { minLevel: "medium" as Level, plannedLevel: "medium" as Level, critical: false };
  const highTask = { minLevel: "high" as Level, plannedLevel: "high" as Level, critical: false };

  it("tier 1: same app, other model, when only the model failed", () => {
    const plan = planFallback(failedModel, [cand("B/x", "B", "pb", "high"), cand("A/m2", "A", "pa", "high")], highTask);
    expect(plan).toMatchObject({ kind: "switch", tier: "same-app-other-model", to: { key: "A/m2" } });
  });

  it("an application-wide failure skips the same app and goes to another app", () => {
    const plan = planFallback({ ...failedModel, scope: "application" }, [cand("A/m2", "A", "pa", "high"), cand("B/x", "B", "pb", "high")], highTask);
    expect(plan).toMatchObject({ kind: "switch", tier: "other-app", to: { key: "B/x" } });
  });

  it("a provider-wide failure goes to a different provider first", () => {
    const plan = planFallback({ ...failedModel, scope: "provider" }, [cand("A/m2", "A", "pa", "high"), cand("B/x", "B", "pb", "high")], highTask);
    expect(plan).toMatchObject({ kind: "switch", tier: "other-provider", to: { key: "B/x" } });
  });

  it("same level first, a higher level next, never a lower one while a same-or-higher exists", () => {
    const plan = planFallback(failedModel, [cand("A/low", "A", "pa", "medium"), cand("A/up", "A", "pa", "max"), cand("A/same", "A", "pa", "high")], mediumTask);
    expect(plan).toMatchObject({ kind: "switch", to: { key: "A/same" } });
    const plan2 = planFallback(failedModel, [cand("A/low", "A", "pa", "medium"), cand("A/up", "A", "pa", "max")], mediumTask);
    expect(plan2).toMatchObject({ kind: "switch", to: { key: "A/up" } });
  });

  it("a later tier with the same level beats an earlier tier with a lower one", () => {
    const plan = planFallback(failedModel, [cand("A/low", "A", "pa", "medium"), cand("B/x", "B", "pb", "high")], mediumTask);
    expect(plan).toMatchObject({ kind: "switch", tier: "other-provider", to: { key: "B/x" } });
  });

  it("a one-step downgrade that still meets the minimum is allowed for a non-critical task, recorded as downgrade", () => {
    const plan = planFallback(failedModel, [cand("A/low", "A", "pa", "medium")], mediumTask);
    expect(plan).toMatchObject({ kind: "switch", tier: "downgrade", to: { key: "A/low" } });
  });

  it("a significant drop (two levels) needs the user's approval; an approved one goes ahead", () => {
    const big = { ...failedModel, level: "max" as Level };
    const plan = planFallback(big, [cand("A/low", "A", "pa", "medium")], mediumTask);
    expect(plan).toMatchObject({ kind: "needs-approval", qualityDrop: 2 });
    expect(planFallback(big, [cand("A/low", "A", "pa", "medium")], mediumTask, { approvedDowngrade: true })).toMatchObject({ kind: "switch", tier: "downgrade" });
  });

  it("a critical task is never lowered silently", () => {
    const crit = { minLevel: "medium" as Level, plannedLevel: "high" as Level, critical: true };
    const plan = planFallback(failedModel, [cand("A/low", "A", "pa", "medium")], crit);
    expect(plan.kind).toBe("needs-approval");
  });

  it("nothing meeting the minimum is offered only with approval, and never for a critical task without it", () => {
    const plan = planFallback(failedModel, [cand("A/weak", "A", "pa", "low")], highTask);
    expect(plan).toMatchObject({ kind: "needs-approval", to: { key: "A/weak" } });
    expect(planFallback(failedModel, [cand("A/weak", "A", "pa", "low")], { ...highTask, critical: true }, { approvedDowngrade: true }).kind).toBe("needs-approval");
  });

  it("unavailable, quota-blocked and already-tried candidates are never picked; no candidate means none", () => {
    const plan = planFallback(failedModel, [cand("A/m2", "A", "pa", "high", { available: false, unavailableReason: "resting" }), cand("B/x", "B", "pb", "high", { quotaFit: "no" }), cand("C/x", "C", "pc", "high")], highTask, { excluded: ["C/x"] });
    expect(plan.kind).toBe("none");
    expect(plan.why.join(" ")).toMatch(/skipped A\/m2: resting/);
    expect(plan.why.join(" ")).toMatch(/quota does not fit/);
  });

  it("a candidate with unknown quota comes after one with known room", () => {
    const plan = planFallback({ ...failedModel, scope: "application" }, [cand("B/x", "B", "pb", "high", { quotaFit: "unknown" }), cand("C/x", "C", "pc", "high", { quotaFit: "yes" })], highTask);
    expect(plan).toMatchObject({ kind: "switch", to: { key: "C/x" } });
  });
});

describe("continuity payload", () => {
  const input = { taskId: "t1", originalRequest: "Add retry to src/http.ts\nkeep API", approvedPrompt: { text: "p", hash: "h".repeat(64), version: "task-prompt/1" }, objective: "Add retry", completed: ["wrote retry()"], remaining: ["add tests"], fileChanges: [{ path: "src/http.ts", status: "modified" as const }], diffs: [{ path: "src/http.ts", diff: "+retry" }], tests: [{ command: "npm test", result: "failed" as const }], sessionState: { sessionId: "s1", sessionStatus: "expired" as const }, failed: { appId: "A", providerId: "pa", modelId: "m1", scope: "session" as const, reason: "session expired" }, workspace: { path: "C:/w", leaseFence: 3 } };

  it("carries everything the next app needs, hashed, and is deterministic", () => {
    const p = buildContinuity(input);
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(buildContinuity(input).hash).toBe(p.hash);
    expect(buildContinuity({ ...input, remaining: ["other"] }).hash).not.toBe(p.hash);
  });

  it("renders the original request verbatim, completed vs remaining, diffs, tests and the failure", () => {
    const text = renderContinuity(buildContinuity(input));
    expect(text).toContain("<<<\nAdd retry to src/http.ts\nkeep API\n>>>");
    expect(text).toMatch(/### Completed\n- wrote retry\(\)/);
    expect(text).toMatch(/### Remaining\n- add tests/);
    expect(text).toContain("+retry");
    expect(text).toMatch(/failed: npm test/);
    expect(text).toMatch(/session expired/);
    expect(text).toMatch(/Continue ONLY the unfinished work/);
  });

  it("truncates a huge diff", () => {
    const p = buildContinuity({ ...input, diffs: [{ path: "a", diff: "x".repeat(50_000) }] });
    expect(p.diffs[0]!.diff.length).toBeLessThan(13_000);
  });
});
