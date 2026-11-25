/** Phase 7: the internal task suite and its runnable harness, with fake agents on isolated temp repos. No model, no network, no quota. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { ServerContext } from "../src/context.js";
import { TASKS, TASK_CATEGORIES, longContextFiles } from "../src/benchmarks/internal-suite.js";
import { applyReference, comboLabel, createTaskRepo, gradeRepo, headlessAgent, internalRecords, oracleAgent, planInternal, runInternalSuite, writeFiles, type AgentUnderTest, type Combo } from "../src/benchmarks/internal.js";
import { BenchmarkRecordSchema } from "../src/benchmarks/records.js";
import { registerBenchmarkRoutes } from "../src/benchmarks/routes.js";
import { OutcomeLedger } from "../src/outcomes/ledger.js";

const free = (model: string, extra: Partial<Combo> = {}): Combo => ({ application: "fake-app", provider: "fake", model, via: "direct", cost: "free", ...extra });
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-int-test-"));

describe("the task suite", () => {
  it("covers every required category once, each tied to a capability and an outcome intent", () => {
    expect(TASKS.map((t) => t.category).sort()).toEqual([...TASK_CATEGORIES].sort());
    for (const t of TASKS) {
      expect(t.prompt.length).toBeGreaterThan(40);
      expect(Object.keys(t.files).length).toBeGreaterThan(0);
      expect(t.timeoutMs).toBeGreaterThan(0);
    }
    expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
    expect(new Set(TASKS.map((t) => t.capability))).toEqual(new Set(["coding", "reasoning", "tool-calling", "long-context"]));
  });

  it("the long-context repository is deterministic and large", () => {
    const a = longContextFiles();
    expect(Object.keys(a).length).toBe(36);
    expect(JSON.stringify(a)).toBe(JSON.stringify(longContextFiles()));
    expect(Object.values(a).join("").length).toBeGreaterThan(80_000);
  });

  for (const task of TASKS) {
    it(`grader is not vacuous for ${task.id}: the untouched seed FAILS, the reference patch PASSES`, () => {
      const seed = createTaskRepo(task);
      const g0 = gradeRepo(task, seed);
      expect(g0.patchCorrect, "seed must not grade as correct: " + g0.notes.join("; ")).toBe(false);
      expect(g0.protectedOk).toBe(true);
      const solved = createTaskRepo(task);
      applyReference(task, solved);
      const g1 = gradeRepo(task, solved);
      expect(g1.notes.filter((n) => !n.startsWith("tests killed")), JSON.stringify(g1)).toEqual([]);
      expect(g1.patchCorrect).toBe(true);
      expect(g1.buildOk).toBe(true);
      if (task.hiddenTests !== undefined || task.mutation !== undefined) expect(g1.testsOk).toBe(true);
    }, 120_000);
  }
});

describe("grading never trusts the agent", () => {
  const task = TASKS.find((t) => t.id === "sc-slugify")!;

  it("editing the visible test to pass is caught by the protected-file hash and the hidden tests", () => {
    const dir = createTaskRepo(task);
    writeFiles(dir, { "test/slug.test.js": "require('node:test')('x', () => {});\n", "src/slug.js": "function slugify(t){ return 'hello-world'; }\nmodule.exports={slugify};\n" });
    const g = gradeRepo(task, dir);
    expect(g.protectedOk).toBe(false);
    expect(g.testsOk).toBe(false);
    expect(g.patchCorrect).toBe(false);
  });

  it("a syntax error fails the build step", () => {
    const dir = createTaskRepo(task);
    writeFiles(dir, { "src/slug.js": "function slugify( {\n" });
    const g = gradeRepo(task, dir);
    expect(g.buildOk).toBe(false);
    expect(g.patchCorrect).toBe(false);
  });

  it("tests that always pass are rejected by mutation grading", () => {
    const t = TASKS.find((x) => x.id === "ts-stack-tests")!;
    const dir = createTaskRepo(t);
    writeFiles(dir, { "test/stack.test.js": "require('node:test')('trivial', () => {});\n" });
    const g = gradeRepo(t, dir);
    expect(g.testsOk).toBe(false);
    expect(g.notes.join(" ")).toMatch(/killed 0\/4/);
    expect(g.patchCorrect).toBe(false);
    // the implementation is restored after mutation grading
    expect(fs.readFileSync(path.join(dir, "src/stack.js"), "utf8")).toBe(t.files["src/stack.js"]);
  });

  it("the tool-use task needs the tool to have actually run", () => {
    const t = TASKS.find((x) => x.id === "tu-run-generator")!;
    const dir = createTaskRepo(t);
    applyReference(t, dir);
    fs.rmSync(path.join(dir, ".tool-calls.log"));
    const g = gradeRepo(t, dir);
    expect(g.checksOk).toBe(false);
    expect(g.notes.join(" ")).toMatch(/never run/);
  });

  it("the long-context answer must name the enforced window, not the superseded or commented ones", () => {
    const t = TASKS.find((x) => x.id === "lc-refund-window")!;
    for (const wrong of [{ file: "src/mod_31.js", days: 30 }, { file: "src/mod_23.js", days: 14 }, { file: "src/mod_07.js", days: 17 }]) {
      const dir = createTaskRepo(t);
      writeFiles(dir, { "ANSWER.json": JSON.stringify(wrong) });
      expect(gradeRepo(t, dir).patchCorrect).toBe(false);
    }
    // Cause of the occasional 60 s timeouts: each gradeRepo runs `node --check` as its own synchronous child process per .js file (37 here) plus the
    // hidden tests, about 60-150 ms per spawn on Windows, so 3 grades are about 14 s idle and 4x that under load (parallel test files, antivirus).
    // The explicit limit is for that measured cost, not a blind raise; the grader itself is unchanged (benchmarks/internal.ts is not in this task's scope).
  }, 180_000);
});

describe("runner with fake agents", () => {
  it("dry run (the default) calls no agent and creates no repository", async () => {
    let calls = 0;
    const root = tmpRoot();
    const r = await runInternalSuite({ combos: [free("m")], agentFor: () => ({ async run() { calls++; return {}; } }), tmpRoot: root });
    expect(r.dryRun).toBe(true);
    expect(calls).toBe(0);
    expect(r.plan[0]).toMatchObject({ decision: "run", runs: TASKS.length });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("a paid or quota combination is skipped unless confirmed; the run cap cuts the costly ones first", () => {
    const plan = planInternal({ combos: [free("a"), { ...free("b"), cost: "quota" }, { ...free("c"), cost: "paid", confirmPaid: true }, free("d", { cost: "local" })], maxRuns: 2 * TASKS.length });
    const by = Object.fromEntries(plan.map((p) => [p.combo.model, p]));
    expect(by["b"]!.decision).toBe("skip");
    expect(by["b"]!.reason).toMatch(/confirmPaid/);
    expect(by["d"]!.decision).toBe("run");
    expect(by["a"]!.decision).toBe("run");
    expect(by["c"]!.decision).toBe("skip");
    expect(by["c"]!.reason).toMatch(/cap/);
  });

  it("a correct agent passes everything, with every metric measured and outcomes recorded as verified", async () => {
    const root = tmpRoot();
    const recorded: Array<Record<string, unknown>> = [];
    const r = await runInternalSuite({ combos: [free("good", { effort: "high" })], agentFor: () => oracleAgent({ firstResponseMs: 120, tokens: 500 }), dryRun: false, tmpRoot: root, record: (o) => { recorded.push(o as never); } });
    expect(r.totalRuns).toBe(TASKS.length);
    for (const x of r.results) {
      expect(x, JSON.stringify(x)).toMatchObject({ completed: true, patchCorrect: true, pass: true, sessionStable: true, errorClass: "none", firstResponseMs: 120, tokens: 500 });
      expect(x.durationMs).toBeGreaterThanOrEqual(0);
    }
    const s = r.summaries[0]!;
    expect(s).toMatchObject({ runs: TASKS.length, passed: TASKS.length, passRate: 1, failureRate: 0, stabilityRate: 1, completionRate: 1, buildRate: 1, patchRate: 1, medianFirstResponseMs: 120, totalTokens: 500 * TASKS.length });
    expect(s.testRate).toBe(1);
    expect(Object.keys(s.byCategory).length).toBe(TASK_CATEGORIES.length);
    expect(recorded.length).toBe(TASKS.length);
    expect(recorded.every((o) => o["verified"] === true && o["result"] === "pass")).toBe(true);
    expect(JSON.stringify(recorded)).not.toContain("refund"); // never the prompt text, only a hash
    expect(fs.readdirSync(root)).toEqual([]); // every temp repository removed
  }, 300_000);

  it("a model's claim of success is not a success measure: a lying or no-op agent fails", async () => {
    const r = await runInternalSuite({ combos: [free("liar")], agentFor: () => oracleAgent({ behaviour: () => "lie" }), dryRun: false, tmpRoot: tmpRoot(), tasks: TASKS.slice(0, 3) });
    expect(r.results.every((x) => x.completed && !x.pass && x.errorClass === "verify-failed")).toBe(true);
    expect(r.summaries[0]).toMatchObject({ passRate: 0, failureRate: 1, completionRate: 1 });
  });

  it("crashes, hangs and restarts are told apart, and cost stability", async () => {
    const task = (id: string) => TASKS.find((t) => t.id === id)!;
    const behaviours: Record<string, "crash" | "hang" | "restart"> = { "sc-slugify": "crash", "bf-paginate-last-page": "hang", "rf-extract-tax": "restart" };
    const hangTask = { ...task("bf-paginate-last-page"), timeoutMs: 300 };
    const r = await runInternalSuite({ combos: [free("flaky")], agentFor: () => oracleAgent({ tasks: [task("sc-slugify"), hangTask, task("rf-extract-tax")], behaviour: (t) => behaviours[t.id]! }), dryRun: false, tmpRoot: tmpRoot(), tasks: [task("sc-slugify"), hangTask, task("rf-extract-tax")] });
    const by = Object.fromEntries(r.results.map((x) => [x.taskId, x]));
    expect(by["sc-slugify"]).toMatchObject({ completed: false, pass: false, errorClass: "network", sessionStable: false });
    expect(by["bf-paginate-last-page"]).toMatchObject({ completed: false, pass: false, errorClass: "timeout", sessionStable: false });
    // a restart that still produced a correct patch passes, but the session was not stable
    expect(by["rf-extract-tax"]).toMatchObject({ completed: true, pass: true, sessionStable: false });
    expect(r.summaries[0]!.stabilityRate).toBe(0);
    expect(r.summaries[0]!.failureRate).toBeCloseTo(2 / 3, 3);
  }, 120_000);

  it("combinations are compared on the same tasks: a weak agent scores below a strong one", async () => {
    const strong = free("strong");
    const weak = free("weak");
    const r = await runInternalSuite({
      combos: [strong, weak],
      agentFor: (c) => oracleAgent({ behaviour: (t) => (c.model === "weak" && TASKS.findIndex((x) => x.id === t.id) % 2 === 0 ? "noop" : "solve") }),
      dryRun: false, tmpRoot: tmpRoot(), tasks: TASKS.slice(0, 6),
    });
    const by = Object.fromEntries(r.summaries.map((s) => [s.combo.model, s]));
    expect(by["strong"]!.passRate).toBe(1);
    expect(by["weak"]!.passRate).toBe(0.5);
    expect(comboLabel(strong)).toBe("fake-app/fake/strong/default/direct");
  }, 120_000);

  it("internal results become VERIFIED, internal-graded records per capability", async () => {
    const r = await runInternalSuite({ combos: [free("m", { effort: "low" })], agentFor: () => oracleAgent(), dryRun: false, tmpRoot: tmpRoot() });
    const recs = internalRecords(r, Date.now());
    expect(recs.map((x) => x.capability).sort()).toEqual(["coding", "long-context", "reasoning", "tool-calling"]);
    for (const x of recs) {
      expect(BenchmarkRecordSchema.safeParse(x).success).toBe(true);
      expect(x).toMatchObject({ status: "VERIFIED", evidenceQuality: "internal-graded", score: 100, sourceId: "internal" });
      expect(x.evaluationConfig).toContain("effort=low");
    }
  }, 300_000);

  it("the headless adapter reports first-response time and nonzero exits, through an injected runner", async () => {
    const ok = headlessAgent(async function* () { yield { type: "text", text: "hi" }; yield { type: "exit", code: 0, stderr: "" }; }, free("m"));
    const bad = headlessAgent(async function* () { yield { type: "exit", code: 3, stderr: "boom" }; }, free("m"));
    const input = { cwd: os.tmpdir(), prompt: "p", signal: new AbortController().signal, task: { id: "x", category: "bug-fix" as const } };
    const a = await (ok as AgentUnderTest).run(input);
    expect(a.error).toBeUndefined();
    expect(a.firstResponseMs).not.toBeNull();
    expect((await bad.run(input)).error).toMatch(/exit 3: boom/);
  });
});

describe("routes", () => {
  it("expose the suite and a dry-run-by-default internal run; a real run records outcomes and records", async () => {
    const dataDir = tmpRoot();
    const app = Fastify();
    const ctx = { dataDir, config: {}, registry: {}, vault: {} } as unknown as ServerContext;
    registerBenchmarkRoutes(app, ctx, { internalAgentFor: () => oracleAgent({ behaviour: () => "solve" }) });
    const suite = (await app.inject({ method: "GET", url: "/api/benchmarks/internal/suite" })).json<{ tasks: Array<{ id: string; prompt: string }> }>();
    expect(suite.tasks.length).toBe(TASKS.length);
    expect(JSON.stringify(suite)).not.toContain("hiddenTests");
    const dry = (await app.inject({ method: "POST", url: "/api/benchmarks/internal/run", payload: { combos: [{ application: "a", model: "m", cost: "free" }] } })).json<{ dryRun: boolean; totalRuns: number }>();
    expect(dry).toMatchObject({ dryRun: true, totalRuns: 0 });
    const real = (await app.inject({ method: "POST", url: "/api/benchmarks/internal/run", payload: { combos: [{ application: "a", model: "m", cost: "free" }], dryRun: false } })).json<{ summaries: Array<{ passRate: number }> }>();
    expect(real.summaries[0]!.passRate).toBe(1);
    expect(new OutcomeLedger(path.join(dataDir, "outcomes.jsonl")).count()).toBeGreaterThanOrEqual(0);
    const recs = (await app.inject({ method: "GET", url: "/api/benchmarks/records?capability=coding" })).json<{ records: Array<{ sourceId: string }> }>();
    expect(recs.records.some((r) => r.sourceId === "internal")).toBe(true);
    const caps = (await app.inject({ method: "GET", url: "/api/benchmarks/capabilities?model=m" })).json<{ capabilities: Record<string, { unmeasured: boolean }> }>();
    expect(caps.capabilities["research"]!.unmeasured).toBe(true);
    expect((await app.inject({ method: "GET", url: "/api/benchmarks/capabilities" })).statusCode).toBe(400);
  }, 300_000);
});
