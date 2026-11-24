/** RLVR rewards, hacking guard, trajectory schema/recorder, progress/trend logic and training exports. Unit tests on fixtures and temp dirs only. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildGroups, buildProgressReport, buildRftSet, calibrationTable, compareProportions, compositeReward, DEFAULT_WEIGHTS, groupAdvantages, hackingGuard,
  loadProgressInputs, outcomeReward, protectedViolations, readTrajectories, redactTrajectory, renderMarkdown, routingReward, schemaValidity, toJsonl,
  toolCallValidity, TrajectoryRecorder, TrajectorySchema, wilson, writeJsonl, type Outcome, type RewardInput, type Trajectory, type TrajectoryInput,
} from "../src/rlvr/index.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-test-"));
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

const good: RewardInput = { verdict: "pass", verifierSource: "harness", verificationRan: true };

describe("rewards", () => {
  it("gives credit only for a verified pass", () => {
    expect(outcomeReward("pass")).toBe(1);
    expect(outcomeReward("fail")).toBe(0);
    expect(outcomeReward("unverified")).toBe(0);
    expect(outcomeReward("not-applicable")).toBe(0);
  });

  it("scores tool calls and schemas", () => {
    expect(toolCallValidity([])).toBeNull();
    expect(toolCallValidity([{ name: "a", known: true, argsValid: true }, { name: "b", known: true, argsValid: false }, { name: "x", known: false, argsValid: true }])).toBeCloseTo(1 / 3);
    const s = z.object({ app: z.string() });
    expect(schemaValidity({ app: "x" }, s)).toBe(1);
    expect(schemaValidity({ app: 3 }, s)).toBe(0);
  });

  it("routing reward: no credit unverified, zero on fail or fallback, over-provision costs", () => {
    const base = { decidedApp: "a", decidedLevel: "hard", finalApp: "a", verdict: "pass" as const };
    expect(routingReward({ ...base, verdict: "unverified" })).toBeNull();
    expect(routingReward({ ...base, verdict: "fail" })).toBe(0);
    expect(routingReward({ ...base, finalApp: "b" })).toBe(0);
    expect(routingReward(base)).toBe(1);
    expect(routingReward({ ...base, minPassingLevel: "easy" })).toBeCloseTo(0.5);
    expect(routingReward({ ...base, minPassingLevel: "hard" })).toBe(1);
  });

  it("composite: a verified pass beats everything, penalties subtract, weights are documented", () => {
    const pass = compositeReward({ ...good, toolCalls: [{ name: "t", known: true, argsValid: true }], schemaOk: 1, routing: { decidedApp: "a", decidedLevel: "easy", finalApp: "a", verdict: "pass" } });
    expect(pass.total).toBeCloseTo(DEFAULT_WEIGHTS.outcome + DEFAULT_WEIGHTS.tool + DEFAULT_WEIGHTS.schema + DEFAULT_WEIGHTS.routing);
    const slow = compositeReward({ ...good, durationMs: 100, budgetMs: 100, quotaFraction: 1, fallbackHops: 3, repairRounds: 2 });
    expect(slow.total).toBeCloseTo(1 - 0.2);
    const fail = compositeReward({ ...good, verdict: "fail", toolCalls: [{ name: "t", known: true, argsValid: true }], schemaOk: 1 });
    expect(fail.components.outcome).toBe(0);
    expect(fail.total).toBeLessThanOrEqual(0.1);
    expect(fail.total).toBeLessThan(pass.total);
  });

  it("format shaping can never rival a pass", () => {
    const r = compositeReward({ ...good, verdict: "fail", toolCalls: [{ name: "t", known: true, argsValid: true }], schemaOk: 1 }, { ...DEFAULT_WEIGHTS, tool: 5, schema: 5 });
    expect(r.total).toBeLessThanOrEqual(0.1);
  });
});

describe("reward-hacking guard", () => {
  it("zeroes reward when verification did not run, even if the claimed verdict is pass", () => {
    const r = compositeReward({ ...good, verificationRan: false });
    expect(r.total).toBe(0);
    expect(r.guard.reasons).toContain("verification-not-run");
    expect(r.unguardedTotal).toBeGreaterThan(0.9);
  });

  it("zeroes reward for unverified and not-applicable verdicts", () => {
    expect(compositeReward({ ...good, verdict: "unverified" }).total).toBe(0);
    expect(compositeReward({ ...good, verdict: "not-applicable" }).guard.tripped).toBe(true);
  });

  it("zeroes reward when the model graded itself", () => {
    const r = compositeReward({ ...good, verifierSource: "model" });
    expect(r.total).toBe(0);
    expect(r.guard.reasons).toContain("self-graded");
  });

  it("zeroes reward when tests were modified, by flag or by protected path", () => {
    expect(compositeReward({ ...good, testsModified: true }).total).toBe(0);
    const v = protectedViolations([
      { path: "src/a.ts", status: "modified" },
      { path: "tests/a.test.ts", status: "modified" },
      { path: "tests\\b.test.ts", status: "deleted" },
      { path: "tests/new.test.ts", status: "created" },
      { path: "vitest.config.ts", status: "modified" },
      { path: "package.json", status: "modified" },
    ]);
    expect(v).toEqual(["tests/a.test.ts", "tests/b.test.ts", "vitest.config.ts", "package.json"]);
    const r = compositeReward({ ...good, protectedViolations: v });
    expect(r.total).toBe(0);
    expect(r.guard.reasons).toEqual(["tests-modified"]);
  });

  it("passes a clean verified run and flags an errored verifier", () => {
    expect(hackingGuard({ verdict: "pass", verifierSource: "harness", verificationRan: true, testsModified: false }).tripped).toBe(false);
    expect(hackingGuard({ verdict: "pass", verifierSource: "harness", verificationRan: true, testsModified: false, verifierErrored: true }).reasons).toEqual(["verifier-errored"]);
  });
});

function traj(over: Partial<TrajectoryInput> & { id: string; prompt?: string; reward?: Parameters<typeof compositeReward>[0] }): TrajectoryInput {
  const rin = over.reward ?? good;
  const rb = compositeReward(rin);
  return {
    trajectoryId: over.id, taskId: "task_" + over.id, attemptId: "att_" + over.id, promptHash: over.prompt ?? "p1",
    decision: { app: "opencode", model: "m1", effort: null, level: "medium", via: "acp", intent: "fix", fallbacks: [], ...(over.decision ?? {}) },
    verification: { status: rin.verdict, source: rin.verifierSource, ran: rin.verificationRan, testsModified: rin.testsModified ?? false, protectedViolations: [...(rin.protectedViolations ?? [])], errored: false },
    reward: { components: rb.components, total: rb.total, unguardedTotal: rb.unguardedTotal, guard: rb.guard },
    startedAt: NOW - 1000, endedAt: NOW,
    ...(over.split !== undefined ? { split: over.split } : {}),
    ...(over.promptText !== undefined ? { promptText: over.promptText } : {}),
    ...(over.actions !== undefined ? { actions: over.actions } : {}),
  };
}

describe("trajectory schema and recorder", () => {
  it("validates, defaults and rejects bad rows", () => {
    const t = TrajectorySchema.parse(traj({ id: "a" }));
    expect(t.schema).toBe(1);
    expect(t.split).toBe("train");
    expect(t.actions).toEqual([]);
    expect(() => TrajectorySchema.parse({ ...traj({ id: "a" }), startedAt: -1 })).toThrow();
    expect(() => TrajectorySchema.parse({ ...traj({ id: "a" }), verification: { status: "maybe", source: "harness", ran: true } })).toThrow();
  });

  it("appends, redacts secrets, drops prompt text unless opted in, skips torn lines", () => {
    const dir = tmp();
    const secret = "sk-ant-" + "a".repeat(30);
    const rec = new TrajectoryRecorder(dir, { allowInsideRepo: true });
    rec.record(traj({ id: "a", promptText: "my key is " + secret, actions: [{ kind: "command", name: "run", summary: "Bearer " + "x".repeat(24) + " " + secret }] }));
    rec.record(traj({ id: "b" }));
    const text = fs.readFileSync(rec.file, "utf-8");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("my key is");
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    fs.appendFileSync(rec.file, '{"torn":'); // a write cut short
    rec.record(traj({ id: "c" }));
    expect(readTrajectories(rec.file).map((t) => t.trajectoryId)).toEqual(["a", "b", "c"]);

    const withPrompts = new TrajectoryRecorder(tmp(), { storePrompts: true, allowInsideRepo: true });
    const saved = withPrompts.record(traj({ id: "p", promptText: "fix it " + secret }));
    expect(saved.promptText).toContain("[REDACTED]");
    expect(saved.promptText).not.toContain(secret);
  });

  it("is append-only: earlier lines are byte-identical after later records", () => {
    const rec = new TrajectoryRecorder(tmp(), { allowInsideRepo: true });
    rec.record(traj({ id: "a" }));
    const first = fs.readFileSync(rec.file, "utf-8");
    rec.record(traj({ id: "b" }));
    expect(fs.readFileSync(rec.file, "utf-8").startsWith(first)).toBe(true);
  });

  it("refuses a directory inside a git repository", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, ".git"));
    expect(() => new TrajectoryRecorder(path.join(dir, "data"))).toThrow(/git repository/);
  });

  it("redactTrajectory scrubs nested strings", () => {
    const out = redactTrajectory({ a: ["ghp_" + "b".repeat(36)], n: 3 });
    expect(JSON.stringify(out)).not.toContain("ghp_");
    expect(out.n).toBe(3);
  });
});

describe("statistics and trend", () => {
  it("wilson interval", () => {
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
    const w = wilson(50, 100);
    expect(w.low).toBeCloseTo(0.404, 2);
    expect(w.high).toBeCloseTo(0.596, 2);
  });

  it("says insufficient data under the minimum sample", () => {
    expect(compareProportions({ n: 5, passes: 5 }, { n: 100, passes: 10 }, 20).label).toBe("insufficient data");
  });

  it("detects improving, regressing and flat", () => {
    expect(compareProportions({ n: 100, passes: 80 }, { n: 100, passes: 50 }, 20).label).toBe("improving");
    expect(compareProportions({ n: 100, passes: 40 }, { n: 100, passes: 70 }, 20).label).toBe("regressing");
    expect(compareProportions({ n: 100, passes: 52 }, { n: 100, passes: 50 }, 20).label).toBe("flat");
  });

  it("a small difference at a small sample is flat, not improving", () => {
    expect(compareProportions({ n: 20, passes: 12 }, { n: 20, passes: 9 }, 20).label).toBe("flat");
  });
});

let seq = 0;
function outcome(over: Partial<Outcome> & { daysAgo: number; result: "pass" | "fail" }): Outcome {
  const { daysAgo, ...rest } = over;
  return {
    id: "o" + seq++, at: NOW - daysAgo * DAY, app: "opencode", model: "m1", via: "acp", intent: "fix", level: "medium",
    outcome: over.result === "pass" ? 1 : -1, errorClass: over.result === "pass" ? "none" : "verify-failed", durationMs: 10, verified: true, ...rest,
  } as Outcome;
}

function many(n: number, pass: number, daysAgo: number, extra: Partial<Outcome> = {}): Outcome[] {
  return Array.from({ length: n }, (_, i) => outcome({ daysAgo: daysAgo + (i % 3) * 0.1, result: i < pass ? "pass" : "fail", ...extra }));
}

describe("progress report", () => {
  it("never counts unverified or legacy passes as success", () => {
    const rows = [
      outcome({ daysAgo: 1, result: "pass" }),
      outcome({ daysAgo: 1, result: "pass", verified: false }),
      (() => { const o = outcome({ daysAgo: 1, result: "pass" }); delete o.verified; return o; })(),
      outcome({ daysAgo: 1, result: "fail", errorClass: "quota" }),
    ];
    const r = buildProgressReport({ outcomes: rows }, { now: NOW, minSample: 2 });
    expect(r.overall).toMatchObject({ n: 4, creditedPass: 1, uncreditedPass: 2, fail: 1, rate: 0.25 });
    expect(r.notes.join(" ")).toMatch(/predate verification/);
    expect(r.failureModes).toEqual([{ mode: "quota", count: 1, share: 1 }]);
  });

  it("groups by app, model, level, intent, connection and error class", () => {
    const rows = [
      ...many(4, 3, 1, { app: "a", model: "m1", level: "easy", intent: "fix", via: "acp" }),
      ...many(4, 1, 1, { app: "b", model: "m2", level: "hard", intent: "test", via: "headless" }),
    ];
    const r = buildProgressReport({ outcomes: rows }, { now: NOW });
    expect(r.byApp.map((c) => c.key).sort()).toEqual(["a", "b"]);
    expect(r.byModel.map((c) => c.key).sort()).toEqual(["a/m1", "b/m2"]);
    expect(r.byLevel.find((c) => c.key === "easy")?.rate).toBe(0.75);
    expect(r.byIntent.find((c) => c.key === "test")?.rate).toBe(0.25);
    expect(r.byConnection.map((c) => c.key).sort()).toEqual(["acp", "headless"]);
    expect(r.byErrorClass[0]?.key).toBe("verify-failed");
  });

  it("trend: improving, regressing and insufficient on fixtures", () => {
    const improving = [...many(40, 36, 2), ...many(40, 20, 10)];
    const t1 = buildProgressReport({ outcomes: improving }, { now: NOW, windowDays: [7] }).trends[0]!;
    expect(t1.overall.label).toBe("improving");
    expect(t1.byApp[0]?.trend.label).toBe("improving");
    const regressing = [...many(40, 15, 2), ...many(40, 32, 10)];
    expect(buildProgressReport({ outcomes: regressing }, { now: NOW, windowDays: [7] }).trends[0]!.overall.label).toBe("regressing");
    const sparse = [...many(5, 5, 2), ...many(5, 0, 10)];
    expect(buildProgressReport({ outcomes: sparse }, { now: NOW, windowDays: [7] }).trends[0]!.overall.label).toBe("insufficient data");
  });

  it("fallback frequency from tasks and rendering", () => {
    const tasks = [
      { schema: 1, taskId: "t1", status: "COMPLETED", attempts: [{}, {}], fallbacks: [{ tier: "app", reason: "QUOTA 429 after 12s", from: "a", to: "b", at: 1, fromAttempt: "x", continuityHash: null }], finalVerification: { status: "pass" } },
      { schema: 1, taskId: "t2", status: "FAILED", attempts: [{}], fallbacks: [], finalVerification: null },
    ] as unknown as Parameters<typeof buildProgressReport>[0]["tasks"];
    const r = buildProgressReport({ outcomes: many(3, 2, 1), tasks }, { now: NOW, minSample: 2 });
    expect(r.fallbacks).toMatchObject({ tasks: 2, tasksWithFallback: 1, share: 0.5 });
    expect(r.taskStore.meanAttempts).toBe(1.5);
    const md = renderMarkdown(r);
    expect(md).toContain("# RLVR progress report");
    expect(md).toContain("By application");
  });

  it("calibration table: bins, ECE, and no data without a verified verdict", () => {
    const mk = (id: string, c: number, pass: boolean): Trajectory => TrajectorySchema.parse(traj({ id, decision: { app: "a", level: "easy", fallbacks: [], brain: { confidence: c } } as TrajectoryInput["decision"], reward: { ...good, verdict: pass ? "pass" : "fail" } }));
    const ts = [...Array.from({ length: 10 }, (_, i) => mk("h" + i, 0.9, i < 9)), ...Array.from({ length: 10 }, (_, i) => mk("l" + i, 0.2, i < 2))];
    const cal = calibrationTable(ts, 20);
    expect(cal.sufficient).toBe(true);
    expect(cal.ece).toBeCloseTo(0, 5);
    expect(cal.bins[4]).toMatchObject({ n: 10, observedRate: 0.9 });
    const unverified = TrajectorySchema.parse(traj({ id: "u", decision: { app: "a", level: "easy", fallbacks: [], brain: { confidence: 0.5 } } as TrajectoryInput["decision"], reward: { ...good, verdict: "unverified" } }));
    expect(calibrationTable([unverified], 1).n).toBe(0);
    expect(calibrationTable(ts.slice(0, 3), 20).note).toMatch(/insufficient/);
  });

  it("loads inputs read-only from a data dir and leaves files untouched", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "outcomes"));
    const file = path.join(dir, "outcomes", "outcomes.jsonl");
    const body = JSON.stringify(outcome({ daysAgo: 1, result: "pass" })) + "\n" + '{"torn":';
    fs.writeFileSync(file, body);
    fs.writeFileSync(path.join(dir, "task-state.json"), JSON.stringify({ version: 1, tasks: [], leases: [], fence: 0 }));
    const before = fs.statSync(file).mtimeMs;
    const inputs = loadProgressInputs(dir);
    expect(inputs.outcomes).toHaveLength(1);
    expect(inputs.tasks).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe(body);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(loadProgressInputs(path.join(dir, "missing")).outcomes).toEqual([]);
  });
});

describe("training exports", () => {
  it("group advantages: mean-centred, std-normalised, degenerate groups flat", () => {
    const m = groupAdvantages([1, 0, 0, 1]);
    expect(m.advantages).toEqual([0.5, -0.5, -0.5, 0.5]);
    const s = groupAdvantages([1, 0, 0, 1], "std");
    expect(s.advantages[0]).toBeCloseTo(1, 4);
    expect(groupAdvantages([1, 1, 1], "std").advantages).toEqual([0, 0, 0]);
    expect(groupAdvantages([0.4, 0.4]).advantages).toEqual([0, 0]);
  });

  const set = (): Trajectory[] => [
    traj({ id: "a1", prompt: "A" }), traj({ id: "a2", prompt: "A", reward: { ...good, verdict: "fail" } }),
    traj({ id: "a3", prompt: "A", reward: { ...good, verdict: "unverified" } }),
    traj({ id: "a4", prompt: "A", reward: { ...good, testsModified: true } }),
    traj({ id: "b1", prompt: "B" }), traj({ id: "b2", prompt: "B" }),
    traj({ id: "c1", prompt: "C" }),
    traj({ id: "h1", prompt: "H", split: "heldout" }), traj({ id: "h2", prompt: "H", split: "heldout", reward: { ...good, verdict: "fail" } }),
  ].map((t) => TrajectorySchema.parse(t));

  it("builds groups: guarded samples out, singleton and degenerate groups dropped, held-out never exported", () => {
    const g = buildGroups(set());
    expect(g.map((x) => x.promptHash)).toEqual(["A"]);
    const a = g[0]!;
    expect(a.samples.map((s) => s.trajectoryId).sort()).toEqual(["a1", "a2"]);
    expect(a.samples.find((s) => s.trajectoryId === "a1")!.advantage).toBeGreaterThan(0);
    expect(a.samples.find((s) => s.trajectoryId === "a2")!.advantage).toBeLessThan(0);
    expect(a.samples.reduce((s, x) => s + x.advantage, 0)).toBeCloseTo(0);
    expect(buildGroups(set(), { keepDegenerate: true }).map((x) => x.promptHash)).toEqual(["A", "B"]);
  });

  it("optionally punishes tampering and can cap group size", () => {
    const g = buildGroups(set(), { tamperReward: -0.5 });
    const a = g.find((x) => x.promptHash === "A")!;
    expect(a.samples.find((s) => s.trajectoryId === "a4")!.reward).toBe(-0.5);
    expect(a.samples.find((s) => s.trajectoryId === "a3")).toBeUndefined();
    expect(buildGroups(set(), { tamperReward: -0.5, maxGroupSize: 2 })[0]!.size).toBe(2);
  });

  it("RFT set holds only verified passes, capped per prompt, no held-out", () => {
    const rft = buildRftSet(set());
    expect(rft.map((r) => r.trajectoryId).sort()).toEqual(["a1", "b1", "b2", "c1"]);
    expect(buildRftSet(set(), { maxPerPrompt: 1 }).filter((r) => r.promptHash === "B")).toHaveLength(1);
  });

  it("writes JSONL files atomically", () => {
    const f = path.join(tmp(), "x", "groups.jsonl");
    expect(writeJsonl(f, buildGroups(set()))).toBe(1);
    const lines = fs.readFileSync(f, "utf-8").trim().split("\n");
    expect(JSON.parse(lines[0]!).promptHash).toBe("A");
    expect(toJsonl([])).toBe("");
  });
});
