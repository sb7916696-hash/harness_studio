/**
 * Phase 8 + 9 end to end with simulated apps and quota fixtures (no real app, no paid quota): one-hour windows,
 * request exhaustion, provider failure, model unavailability, session expiry, reset windows; safe transfer and
 * no duplicate execution.
 */
import { describe, expect, it } from "vitest";
import type { Level } from "../src/router/levels.js";
import { QuotaLedger } from "../src/router/quota-policy.js";
import type { RankedCandidate } from "../src/router/ranking.js";
import { TaskStore } from "../src/session/task-state.js";
import { TaskRunner, type AttemptOutcome, type Identity, type RunnerDeps } from "../src/session/task-runner.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 22, 9, 0, 0);

interface Fx {
  key: string;
  app: string;
  provider: string;
  model: string;
  level: Level;
}

const MEDIUM_TASK = "implement a parser for src/a.ts, src/b.ts and src/c.ts and write tests";
const EASY_TASK = "Fix the typo in README.md";
const HARD_TASK = "Redesign the authentication architecture across the whole codebase, fix the race condition and migrate the database for production";

function world(fixtures: Fx[], script: (req: { fx: Fx; call: number; prompt: string; remaining: string[]; ctl: Parameters<RunnerDeps["run"]>[0]["ctl"] }) => AttemptOutcome | Promise<AttemptOutcome>, opts: { verify?: RunnerDeps["verify"]; sessions?: Record<string, "live" | "expired" | "closed"> } = {}) {
  let now = T0;
  const store = new TaskStore({ now: () => now });
  const ledger = new QuotaLedger();
  const resting = new Map<string, { until: number; reason: string }>();
  const calls: Array<{ key: string; prompt: string; remaining: string[] }> = [];
  const stopped: string[] = [];
  const restLog: Array<{ key: string; reason: string }> = [];
  const byKey = new Map(fixtures.map((f) => [f.key, f]));
  const rank = async (): Promise<RankedCandidate[]> =>
    fixtures.map((f, i) => {
      const r = resting.get(f.key) ?? resting.get(f.app + "/*");
      const active = r !== undefined && r.until > now ? r : null;
      return { rank: i + 1, key: f.key, label: f.key, kind: "cli-text", score: 50, tier: "balanced", level: f.level, why: "", explain: { level: f.level, levelBasis: "benchmark", fit: 0, windowMin: null, rest: active === null ? null : { until: active.until, reason: active.reason }, reliability: null, cost: "login", mode: "native", reasonsForBridge: [], model: null, effort: null, unmeasured: false, reasons: [] } } as RankedCandidate;
    });
  const deps: RunnerDeps = {
    store,
    ledger,
    now: () => now,
    rank,
    identify: (c): Identity => {
      const f = byKey.get(c.key)!;
      return { appId: f.app, providerId: f.provider, modelId: f.model, connection: "CLI-HEADLESS" };
    },
    run: async (req) => {
      const fx = byKey.get(req.candidate.key)!;
      const call = calls.filter((c) => c.key === fx.key).length;
      calls.push({ key: fx.key, prompt: req.prompt, remaining: req.remaining });
      return script({ fx, call, prompt: req.prompt, remaining: req.remaining, ctl: req.ctl });
    },
    verify: opts.verify ?? (async () => ({ status: "pass", command: "npm test", detail: "ok" })),
    sessionStatus: async (id) => opts.sessions?.[id] ?? "unknown",
    stopSession: async (id) => void stopped.push(id),
    rest: (key, ms, reason) => {
      resting.set(key, { until: now + ms, reason });
      restLog.push({ key, reason });
    },
  };
  return { runner: new TaskRunner(deps), store, ledger, calls, stopped, restLog, resting, advance: (ms: number) => void (now += ms), deps };
}

const ok = (extra: Partial<Extract<AttemptOutcome, { status: "completed" }>> = {}): AttemptOutcome => ({ status: "completed", output: "done", ...extra });

describe("a normal task", () => {
  it("picks the adequate (not the most powerful) model for easy work, verifies, and only then COMPLETES; the prompt hash is recorded", async () => {
    const w = world([{ key: "big/m", app: "big", provider: "p1", model: "m", level: "extra" }, { key: "small/m", app: "small", provider: "p2", model: "m", level: "low" }], () => ok({ completed: ["fixed typo"] }));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: EASY_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["small/m"]);
    const rec = w.store.get("t")!;
    expect(rec.attempts[0]).toMatchObject({ app: "small", promptHash: r.prompt.hash, promptVersion: "task-prompt/1" });
    expect(rec.finalVerification).toMatchObject({ status: "pass" });
    expect(rec.events.some((e) => e.type === "analysis")).toBe(true);
    expect(w.calls[0]!.prompt).toContain("<<<\n" + EASY_TASK + "\n>>>");
  });

  it("verification that fails gets up to two repair rounds on the same candidate, then reports FAILED", async () => {
    let verifies = 0;
    const w = world([{ key: "a/m", app: "a", provider: "p", model: "m", level: "medium" }], () => ok(), { verify: async () => ({ status: "fail", command: "npm test", detail: "2 failed " + ++verifies }) });
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("FAILED");
    expect(w.calls).toHaveLength(3); // the first run + two repair rounds
    expect(w.calls[1]!.prompt).toMatch(/Verification failed: npm test/);
  });

  it("a repair that fixes it completes the task", async () => {
    let n = 0;
    const w = world([{ key: "a/m", app: "a", provider: "p", model: "m", level: "medium" }], () => ok(), { verify: async () => (n++ === 0 ? { status: "fail", command: "npm test", detail: "1 failed" } : { status: "pass", command: "npm test", detail: "ok" }) });
    expect((await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK })).status).toBe("COMPLETED");
  });

  it("changes nothing could verify end in NEEDS_REVIEW, not COMPLETED", async () => {
    const w = world([{ key: "a/m", app: "a", provider: "p", model: "m", level: "medium" }], () => ok(), { verify: async () => ({ status: "unverified", command: null, detail: "no command" }) });
    expect((await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK })).status).toBe("NEEDS_REVIEW");
  });
});

describe("exhaustion: safe transfer, only unfinished work resumes", () => {
  const two: Fx[] = [{ key: "A/m1", app: "A", provider: "pa", model: "m1", level: "medium" }, { key: "B/m1", app: "B", provider: "pb", model: "m1", level: "medium" }];

  it("request exhaustion mid-task: A's output is collected, the old live session is stopped, B continues ONLY the remaining work", async () => {
    const w = world(two, ({ fx, call }) => {
      if (fx.app === "A" && call === 0) return { status: "exhausted", output: "partial", sessionId: "sessA", completed: ["parsed a.ts"], remaining: ["parse b.ts", "write tests"], fileChanges: [{ path: "src/a.ts", status: "modified" }], diffs: [{ path: "src/a.ts", diff: "+parse" }], tests: [{ command: "npm test", result: "failed" }], failure: { state: "QUOTA_EXHAUSTED", detail: "usage limit reached", resetAt: T0 + 60 * MIN } };
      return ok({ completed: ["parse b.ts", "write tests"] });
    }, { sessions: { sessA: "live" } });
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["A/m1", "B/m1"]);
    expect(w.stopped).toEqual(["sessA"]);
    // B was told the remaining work only, the completed work as done, and the user's words verbatim.
    expect(w.calls[1]!.remaining).toEqual(["parse b.ts", "write tests"]);
    expect(w.calls[1]!.prompt).toMatch(/### Completed\n- parsed a\.ts/);
    expect(w.calls[1]!.prompt).toMatch(/Continue ONLY the unfinished work/);
    expect(w.calls[1]!.prompt).toContain("<<<\n" + MEDIUM_TASK + "\n>>>");
    expect(w.calls[1]!.prompt).toContain("+parse");
    // The audit record.
    const rec = w.store.get("t")!;
    expect(rec.attempts.map((a) => a.state)).toEqual(["EXHAUSTED", "COMPLETED"]);
    expect(rec.attempts[0]!.failure).toMatchObject({ scope: "application", reason: "usage limit reached" });
    expect(rec.fallbacks).toHaveLength(1);
    expect(rec.fallbacks[0]).toMatchObject({ tier: "other-app", from: "A/m1", to: "B/m1" });
    expect(rec.fileChanges).toEqual([{ path: "src/a.ts", status: "modified" }]);
    expect(rec.tests).toHaveLength(1);
    expect(r.continuity?.hash).toMatch(/^[0-9a-f]{64}$/);
    // A is set aside for the whole app until its reset.
    expect(w.restLog[0]).toMatchObject({ key: "A/*" });
  });

  it("nothing runs twice: each candidate ran once for the failed step, and the lease was handed over", async () => {
    const w = world(two, ({ fx, call }) => (fx.app === "A" && call === 0 ? { status: "exhausted", output: "", failure: { state: "QUOTA_EXHAUSTED", detail: "usage limit" } } : ok()));
    await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(w.calls.filter((c) => c.key === "A/m1")).toHaveLength(1);
    expect(w.store.leaseOf("C:/ws")).toBeUndefined();
    const fences = w.store.get("t")!.attempts.map((a) => a.leaseFence);
    expect(fences[1]).toBeGreaterThan(fences[0]!);
  });

  it("an expired old session is not stopped (it is gone), and the failure is recorded as session scope with no rest", async () => {
    const w = world(two, ({ fx, call }) => (fx.app === "A" && call === 0 ? { status: "failed", output: "", sessionId: "sessA", failure: { state: "failed", detail: "Your session has expired, please log in again" } } : ok()), { sessions: { sessA: "expired" } });
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.stopped).toEqual([]);
    expect(w.store.get("t")!.attempts[0]!.failure?.scope).toBe("session");
    expect(w.restLog).toEqual([]);
    expect(r.continuity?.sessionState.sessionStatus).toBe("expired");
  });

  it("model unavailable: the same application's other model takes over (tier 1) and the app is not rested", async () => {
    const w = world([{ key: "A/m1", app: "A", provider: "pa", model: "m1", level: "medium" }, { key: "A/m2", app: "A", provider: "pa", model: "m2", level: "medium" }, { key: "B/m1", app: "B", provider: "pb", model: "m1", level: "medium" }], ({ fx }) => (fx.key === "A/m1" ? { status: "failed", output: "", failure: { state: "failed", detail: "This model is not available right now" } } : ok()));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["A/m1", "A/m2"]);
    expect(w.store.get("t")!.fallbacks[0]!.tier).toBe("same-app-other-model");
    expect(w.restLog).toEqual([{ key: "A/m1", reason: expect.any(String) }]);
  });

  it("provider failure (billing): the whole provider rests and a different provider continues", async () => {
    const w = world([{ key: "A/m1", app: "A", provider: "pa", model: "m1", level: "medium" }, { key: "A/m2", app: "A", provider: "pa", model: "m2", level: "medium" }, { key: "B/m1", app: "B", provider: "pb", model: "m1", level: "medium" }], ({ fx }) => (fx.app === "A" ? { status: "exhausted", output: "", failure: { state: "BILLING_REQUIRED", detail: "add credits to continue" } } : ok()));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["A/m1", "B/m1"]);
    expect(w.store.get("t")!.fallbacks[0]!.tier).toBe("other-provider");
    expect(w.restLog[0]!.key).toBe("A/*");
  });

  it("an executor that throws is a failure like any other, not a crash", async () => {
    const w = world(two, ({ fx, call }) => {
      if (fx.app === "A" && call === 0) throw new Error("ECONNRESET");
      return ok();
    });
    expect((await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK })).status).toBe("COMPLETED");
  });

  it("every candidate fails: the task is SUSPENDED with its saved state, never RUNNING", async () => {
    const w = world(two, () => ({ status: "exhausted", output: "", completed: ["step 1"], failure: { state: "QUOTA_EXHAUSTED", detail: "usage limit" } }));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("SUSPENDED");
    expect(w.store.displayStatus("t")).toBe("SUSPENDED");
    expect(w.store.get("t")!.completed).toEqual(["step 1"]);
    expect(w.store.leaseOf("C:/ws")).toBeUndefined();
    expect(w.store.recoverable("t").ok).toBe(true);
  });
});

describe("quota fixtures before the start", () => {
  const two: Fx[] = [{ key: "A/m1", app: "A", provider: "pa", model: "m1", level: "medium" }, { key: "B/m1", app: "B", provider: "pb", model: "m1", level: "medium" }];

  it("an application whose one-hour window cannot take the task is skipped; after the reset it is used again", async () => {
    const w = world(two, () => ok());
    // A's 60 minute window started 58 minutes ago: only 2 minutes (inside the safety margin) are left.
    w.ledger.setLimit({ scope: "application", subject: "A", windowMinutes: 60, evidence: "app-reported" });
    w.ledger.record("application", "A", T0 - 58 * MIN, { requests: 1 });
    const first = await w.runner.run({ taskId: "t1", workspace: "C:/ws1", request: MEDIUM_TASK });
    expect(first.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["B/m1"]);
    expect(first.log.join(" ")).toMatch(/skipped A\/m1: .*time window ends in 2 min/);
    // The window resets: A is a candidate again.
    w.advance(10 * MIN);
    const second = await w.runner.run({ taskId: "t2", workspace: "C:/ws2", request: MEDIUM_TASK });
    expect(second.status).toBe("COMPLETED");
    expect(w.calls.at(-1)!.key).toBe("A/m1");
  });

  it("request exhaustion by the ledger blocks the app before it is asked", async () => {
    const w = world(two, () => ok());
    w.ledger.setLimit({ scope: "application", subject: "A", maxRequests: 2, windowMinutes: 60, evidence: "provider-header" });
    w.ledger.record("application", "A", T0 - 5 * MIN, { requests: 2 });
    await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(w.calls.map((c) => c.key)).toEqual(["B/m1"]);
  });

  it("a window shorter than the task: the work is checkpointed before the window ends and handed over", async () => {
    const w = world(two, ({ fx, ctl }) => {
      if (fx.app === "A") {
        ctl.progress({ completed: ["part 1"], remaining: ["part 2"] });
        expect(ctl.checkpointDue()).toBe(false);
        w.advance(8 * MIN); // time passes inside the attempt; the window now ends inside the margin
        expect(ctl.checkpointDue()).toBe(true);
        return { status: "exhausted", output: "saved", completed: ["part 1"], remaining: ["part 2"], failure: { state: "QUOTA_EXHAUSTED", detail: "time window ending: progress saved", proactive: true } };
      }
      return ok({ completed: ["part 2"] });
    });
    w.ledger.setLimit({ scope: "application", subject: "A", windowMinutes: 60, evidence: "app-reported" });
    w.ledger.record("application", "A", T0 - 50 * MIN, { requests: 1 });
    // A is the better-ranked first candidate; make B resting-free but lower ranked by listing A first.
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.calls.map((c) => c.key)).toEqual(["A/m1", "B/m1"]);
    expect(w.calls[1]!.remaining).toEqual(["part 2"]);
    expect(w.store.get("t")!.completed).toEqual(["part 1", "part 2"]);
  });

  it("no quota figure is known: the run still goes ahead under the conservative policy, and records the unknown evidence", async () => {
    const w = world(two, () => ok());
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(r.status).toBe("COMPLETED");
    expect(w.store.get("t")!.attempts[0]!.quota.every((q) => q.evidence === "none")).toBe(true);
  });
});

describe("quality floor and approval", () => {
  it("hard work with only weak candidates is not routed to them: it waits for the user's approval", async () => {
    const w = world([{ key: "w/m", app: "w", provider: "p", model: "m", level: "low" }], () => ok());
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: HARD_TASK });
    expect(r.status).toBe("AWAITING_APPROVAL");
    expect(r.message).toMatch(/needs your approval|approval/);
    expect(w.calls).toHaveLength(0);
    expect(w.store.displayStatus("t")).toBe("AWAITING_APPROVAL");
  });

  it("an approval for a non-critical task lets the best available run; a critical one still does not run silently", async () => {
    const w = world([{ key: "w/m", app: "w", provider: "p", model: "m", level: "medium" }], () => ok());
    const crit = await w.runner.run({ taskId: "c", workspace: "C:/ws", request: HARD_TASK, approvedDowngrade: true });
    expect(crit.analysis.critical).toBe(true);
    expect(crit.status).not.toBe("COMPLETED");
    expect(w.calls).toHaveLength(0);
    const w2 = world([{ key: "w/m", app: "w", provider: "p", model: "m", level: "low" }], () => ok());
    const r = await w2.runner.run({ taskId: "t", workspace: "C:/ws", request: "implement a parser for src/a.ts, src/b.ts, src/c.ts and src/d.ts, write tests and refactor the module", approvedDowngrade: true });
    expect(r.analysis.minLevel).not.toBe("low");
    expect(r.status).toBe("COMPLETED");
  });

  it("a fallback below the task's minimum asks first and runs nothing more", async () => {
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "high" }, { key: "C/m", app: "C", provider: "pc", model: "m", level: "medium" }], ({ fx }) => (fx.app === "A" ? { status: "exhausted", output: "", completed: ["part 1"], failure: { state: "QUOTA_EXHAUSTED", detail: "usage limit" } } : ok()));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: "Refactor the module across src/a.ts, src/b.ts, src/c.ts, src/d.ts, src/e.ts and optimize the algorithm, write tests" });
    expect(r.analysis.minLevel).toBe("high");
    expect(r.status).toBe("AWAITING_APPROVAL");
    expect(w.calls.map((c) => c.key)).toEqual(["A/m"]);
    expect(r.pendingApproval).toMatchObject({ kind: "needs-approval" });
    expect(w.store.get("t")!.completed).toEqual(["part 1"]);
    expect(w.store.displayStatus("t")).toBe("AWAITING_APPROVAL");
  });

  it("a one-level fallback that still meets the minimum goes ahead without asking", async () => {
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "high" }, { key: "B/m", app: "B", provider: "pb", model: "m", level: "medium" }], ({ fx }) => (fx.app === "A" ? { status: "exhausted", output: "", failure: { state: "QUOTA_EXHAUSTED", detail: "usage limit" } } : ok()));
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: "implement a parser for src/a.ts, src/b.ts and src/c.ts and write tests" });
    expect(r.analysis.minLevel).toBe("medium");
    expect(r.status).toBe("COMPLETED");
  });
});

describe("no duplicate execution and the brain", () => {
  it("two runs on one workspace at once: the second is refused and nothing runs twice", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "medium" }], async () => {
      await gate;
      return ok();
    });
    const first = w.runner.run({ taskId: "t1", workspace: "C:/ws", request: MEDIUM_TASK });
    await new Promise((r) => setTimeout(r, 20));
    const second = await w.runner.run({ taskId: "t2", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(second.message).toMatch(/Refused/);
    expect(w.calls).toHaveLength(1);
    release();
    expect((await first).status).toBe("COMPLETED");
  });

  it("re-running the same task id while it is live starts nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "medium" }], async () => {
      await gate;
      return ok();
    });
    const first = w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    await new Promise((r) => setTimeout(r, 20));
    const again = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK });
    expect(again.message).toMatch(/Refused|already/);
    expect(w.calls).toHaveLength(1);
    release();
    await first;
  });

  it("a stop request cancels the task and ends the live attempt", async () => {
    const ac = new AbortController();
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "medium" }], () => {
      ac.abort();
      return ok();
    });
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK, signal: ac.signal });
    expect(r.status).toBe("CANCELLED");
    expect(w.store.leaseOf("C:/ws")).toBeUndefined();
  });

  it("an invalid brain opinion is ignored and the rules' class is used, with the reason logged", async () => {
    const w = world([{ key: "A/m", app: "A", provider: "pa", model: "m", level: "medium" }], () => ok());
    const r = await w.runner.run({ taskId: "t", workspace: "C:/ws", request: MEDIUM_TASK, brain: { complexity: "godlike", confidence: 0.99 } });
    expect(r.analysis.source).toBe("rules");
    expect(r.log.join(" ")).toMatch(/brain opinion not used/);
  });
});
