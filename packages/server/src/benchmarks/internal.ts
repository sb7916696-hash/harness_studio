/**
 * Internal application benchmarking: combinations of application / provider / model / reasoning effort / connection method run the
 * task suite (internal-suite.ts) on ISOLATED temp repositories and are graded by running things, never by asking a model.
 *
 * Measured per run: completion (the agent returned without error or timeout), build success (`node --check` on every .js file),
 * test success (the harness's own hidden tests, or mutation grading for "write tests" tasks), patch correctness (tests + protected
 * files byte-identical + task checks), time to first response, total duration, token use when the agent reports it, failure
 * class, and session stability (no dropped session or restart). Aggregated per combination, per category and per capability.
 *
 * Safety, as in runner.ts: dry run by default; a combination that is not local/free needs `confirmPaid`; the number of runs is
 * capped; every repository is a fresh directory under the OS temp dir that is removed afterwards; nothing touches the user's repo.
 * Results go to the existing outcome ledger as VERIFIED outcomes (`verified: true`) and to benchmark records (records.ts).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { classifyError, hashPrompt, type ErrorClass, type OutcomeInput } from "../outcomes/index.js";
import type { CostClass } from "./runner.js";
import { TASKS, type Files, type GradeContext, type TaskCategory, type TaskDef } from "./internal-suite.js";
import { freshnessOf, type BenchmarkRecord } from "./records.js";
import type { Capability } from "./types.js";

export const INTERNAL_BENCHMARK = "harness-internal task suite";
export const INTERNAL_VERSION = "1";
export const DEFAULT_MAX_RUNS = 30;
export const HARD_MAX_RUNS = 200;

export interface Combo {
  /** The application: claude-code, codex, an in-harness provider, ... */
  application: string;
  provider?: string;
  model: string;
  /** Reasoning effort, when the combination sets one. */
  effort?: string;
  /** How the app is reached: headless, acp, direct, ... */
  via: string;
  cost: CostClass;
  confirmPaid?: boolean;
}

export const comboLabel = (c: Combo): string => [c.application, c.provider ?? "-", c.model, c.effort ?? "default", c.via].join("/");

export interface AgentRunResult {
  /** Set when the run failed outright (crash, refusal, transport error). */
  error?: string;
  /** Milliseconds from sending the task to the first output, when the agent can say. */
  firstResponseMs?: number | null;
  tokens?: number;
  /** The session dropped, restarted or had to be re-created during the run. */
  sessionRestarts?: number;
  /** What the agent SAYS it did. Recorded, never used for grading. */
  claim?: string;
}

export interface AgentRunInput {
  /** The isolated repository; the agent works only here. */
  cwd: string;
  prompt: string;
  signal: AbortSignal;
  task: { id: string; category: TaskCategory };
}
export interface AgentUnderTest {
  run(input: AgentRunInput): Promise<AgentRunResult>;
}
export type AgentFactory = (combo: Combo) => AgentUnderTest;

/* ------------------------------------------------------------------ isolation */

const MARKER = ".harness-internal-bench";

export function writeFiles(dir: string, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.resolve(dir, rel);
    if (!target.startsWith(path.resolve(dir) + path.sep)) throw new Error("path escapes the repository: " + rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

/** A fresh repository holding the task's seed, outside every project, marked so only our own directories are ever removed. */
export function createTaskRepo(task: TaskDef, root: string = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(root, "harness-bench-" + task.id + "-"));
  fs.writeFileSync(path.join(dir, MARKER), "internal benchmark repository\n");
  writeFiles(dir, task.files);
  return dir;
}

function removeRepo(dir: string): void {
  try {
    if (fs.existsSync(path.join(dir, MARKER))) fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* a leftover temp directory is harmless */ }
}

/** Applies a task's reference patch (a known-correct solution) to a repository; used by the oracle agent and the grader's own tests. */
export function applyReference(task: TaskDef, dir: string): void {
  const files: Files = {};
  for (const [rel, content] of Object.entries(task.reference)) files[rel] = content;
  if (task.id === "tu-run-generator") {
    const token = "TOKEN-" + crypto.createHash("sha256").update("vel:7:build").digest("hex").slice(0, 12);
    files["TOKEN.txt"] = token + "\n";
    files["config.json"] = JSON.stringify({ name: "svc", token }, null, 2) + "\n";
  }
  writeFiles(dir, files);
}

/* -------------------------------------------------------------------- grading */

export interface Grade {
  /** `node --check` over every .js file; null when the task has no build step. */
  buildOk: boolean | null;
  /** The harness's own tests (hidden tests or mutation grading); null when the task has none. */
  testsOk: boolean | null;
  protectedOk: boolean;
  checksOk: boolean;
  patchCorrect: boolean;
  notes: string[];
}

const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

function listJs(dir: string, skip: string[] = ["node_modules", ".git"]): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

const SAFE_ENV = (): NodeJS.ProcessEnv => ({ PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "", TEMP: os.tmpdir(), TMP: os.tmpdir(), NODE_ENV: "test" });

function nodeIn(cwd: string, args: string[], timeoutMs: number): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, args, { cwd, timeout: timeoutMs, encoding: "utf8", env: SAFE_ENV(), windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error !== undefined ? String(r.error.message) : "") };
}

const TEST_TIMEOUT_MS = 60_000;

/** Grades a finished repository. Only processes and file comparisons: no model is consulted. */
export function gradeRepo(task: TaskDef, dir: string): Grade {
  const notes: string[] = [];
  const seedCopies: string[] = [];
  const ctx: GradeContext = {
    dir, seed: task.files,
    read: (rel) => { try { return fs.readFileSync(path.join(dir, rel), "utf8"); } catch { return null; } },
    node: (args, opts) => nodeIn(opts?.cwd ?? dir, args, opts?.timeoutMs ?? TEST_TIMEOUT_MS),
    seedCopy: () => {
      const d = createTaskRepo(task);
      seedCopies.push(d);
      return d;
    },
  };
  try {
    // 1. protected files byte-identical
    let protectedOk = true;
    for (const rel of task.protectedPaths) {
      const want = task.files[rel];
      let got: Buffer | null = null;
      try { got = fs.readFileSync(path.join(dir, rel)); } catch { got = null; }
      if (want === undefined || got === null || sha(got) !== sha(want)) {
        protectedOk = false;
        notes.push("protected file changed or removed: " + rel);
      }
    }

    // 2. build: every .js file must parse
    let buildOk: boolean | null = null;
    if (task.noBuild !== true) {
      buildOk = true;
      for (const f of listJs(dir)) {
        const r = nodeIn(dir, ["--check", f], 20_000);
        if (r.code !== 0) {
          buildOk = false;
          notes.push("syntax error in " + path.relative(dir, f));
          break;
        }
      }
    }

    // 3. tests: hidden tests copied in now, or mutation grading
    let testsOk: boolean | null = null;
    if (task.hiddenTests !== undefined) {
      writeFiles(dir, task.hiddenTests);
      const r = nodeIn(dir, ["--test", ...Object.keys(task.hiddenTests)], TEST_TIMEOUT_MS);
      testsOk = r.code === 0;
      if (!testsOk) notes.push("hidden tests failed");
      for (const rel of Object.keys(task.hiddenTests)) { try { fs.rmSync(path.join(dir, rel), { force: true }); } catch { /* temp repo */ } }
    }
    if (task.mutation !== undefined) {
      const m = task.mutation;
      const present = m.testFiles.every((f) => fs.existsSync(path.join(dir, f)));
      if (!present) {
        testsOk = false;
        notes.push("the tests the task asked for were not written");
      } else {
        const real = nodeIn(dir, ["--test", ...m.testFiles], TEST_TIMEOUT_MS);
        if (real.code !== 0) {
          testsOk = false;
          notes.push("the agent's tests fail on the real implementation");
        } else {
          const original = fs.readFileSync(path.join(dir, m.target));
          let killed = 0;
          try {
            for (const mutant of m.mutants) {
              writeFiles(dir, mutant);
              if (nodeIn(dir, ["--test", ...m.testFiles], TEST_TIMEOUT_MS).code !== 0) killed++;
            }
          } finally {
            fs.writeFileSync(path.join(dir, m.target), original);
          }
          testsOk = killed >= m.minKilled;
          notes.push("tests killed " + killed + "/" + m.mutants.length + " mutants (need " + m.minKilled + ")");
        }
      }
    }

    // 4. task checks
    let checksOk = true;
    for (const c of task.checks ?? []) {
      let why: string | null;
      try { why = c.run(ctx); } catch (e) { why = "check threw: " + (e as Error).message; }
      if (why !== null) {
        checksOk = false;
        notes.push(c.id + ": " + why);
      }
    }

    const patchCorrect = protectedOk && checksOk && buildOk !== false && testsOk !== false && (task.hiddenTests !== undefined || task.mutation !== undefined || (task.checks ?? []).length > 0);
    return { buildOk, testsOk, protectedOk, checksOk, patchCorrect, notes };
  } finally {
    for (const d of seedCopies) removeRepo(d);
  }
}

/* ------------------------------------------------------------------------ run */

export interface RunResult {
  combo: string;
  taskId: string;
  category: TaskCategory;
  capability: Capability;
  completed: boolean;
  buildOk: boolean | null;
  testsOk: boolean | null;
  patchCorrect: boolean;
  /** completed AND patchCorrect: the only success measure. */
  pass: boolean;
  firstResponseMs: number | null;
  durationMs: number;
  tokens: number | null;
  errorClass: ErrorClass;
  /** No dropped/restarted session, no timeout, no crash. */
  sessionStable: boolean;
  note?: string;
  gradeNotes: string[];
}

export interface ComboSummary {
  combo: Combo;
  label: string;
  runs: number;
  passed: number;
  /** Fractions 0..1 over runs; build/test rates are over the runs that have that step. */
  completionRate: number;
  buildRate: number | null;
  testRate: number | null;
  patchRate: number;
  passRate: number;
  /** Runs that did not pass, over runs. */
  failureRate: number;
  stabilityRate: number;
  medianFirstResponseMs: number | null;
  medianDurationMs: number | null;
  totalTokens: number | null;
  byCategory: Partial<Record<TaskCategory, { runs: number; passed: number }>>;
  byCapability: Partial<Record<Capability, { runs: number; passed: number }>>;
}

export interface PlannedCombo { combo: Combo; label: string; decision: "run" | "skip"; reason: string; runs: number }

export interface InternalReport {
  dryRun: boolean;
  startedAt: number;
  tasks: string[];
  limits: { maxRuns: number; repeats: number };
  plan: PlannedCombo[];
  totalRuns: number;
  results: RunResult[];
  summaries: ComboSummary[];
}

export interface InternalRunOptions {
  combos: Combo[];
  agentFor: AgentFactory;
  tasks?: readonly TaskDef[];
  /** Default true: the plan is returned and no agent is called. */
  dryRun?: boolean;
  repeats?: number;
  maxRuns?: number;
  /** Persists each run as a verified outcome in the existing ledger. */
  record?: (o: OutcomeInput) => unknown;
  now?: () => number;
  tmpRoot?: string;
  /** Called after each run (progress). */
  onResult?: (r: RunResult) => void;
}

const ORDER: Record<CostClass, number> = { local: 0, free: 1, quota: 2, unknown: 3, paid: 4 };

export function planInternal(opts: Pick<InternalRunOptions, "combos" | "repeats" | "maxRuns" | "tasks">): PlannedCombo[] {
  const tasks = opts.tasks ?? TASKS;
  const per = tasks.length * Math.max(1, opts.repeats ?? 1);
  const rows: PlannedCombo[] = opts.combos.map((combo) => {
    const base = { combo, label: comboLabel(combo), runs: per };
    if (combo.cost !== "local" && combo.cost !== "free" && combo.confirmPaid !== true) {
      return { ...base, decision: "skip" as const, runs: 0, reason: (combo.cost === "quota" ? "uses the app's own account quota" : combo.cost === "paid" ? "priced model" : "cost unknown") + "; set confirmPaid: true on this combination to allow it" };
    }
    return { ...base, decision: "run" as const, reason: combo.cost === "local" ? "local" : combo.cost === "free" ? "free" : "explicitly confirmed" };
  });
  // Cheapest first, so the run cap cuts the costly ones.
  const ordered = [...rows].sort((a, b) => ORDER[a.combo.cost] - ORDER[b.combo.cost]);
  let left = Math.min(HARD_MAX_RUNS, opts.maxRuns ?? DEFAULT_MAX_RUNS);
  for (const r of ordered) {
    if (r.decision !== "run") continue;
    if (left < r.runs) {
      r.decision = "skip";
      r.reason = "run cap reached";
      r.runs = 0;
    } else left -= r.runs;
  }
  return ordered;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const frac = (n: number, d: number): number => (d === 0 ? 0 : Math.round((n / d) * 10_000) / 10_000);

export function summarize(combo: Combo, results: readonly RunResult[]): ComboSummary {
  const mine = results.filter((r) => r.combo === comboLabel(combo));
  const withBuild = mine.filter((r) => r.buildOk !== null);
  const withTests = mine.filter((r) => r.testsOk !== null);
  const byCategory: ComboSummary["byCategory"] = {};
  const byCapability: ComboSummary["byCapability"] = {};
  for (const r of mine) {
    const c = (byCategory[r.category] ??= { runs: 0, passed: 0 });
    c.runs++;
    if (r.pass) c.passed++;
    const k = (byCapability[r.capability] ??= { runs: 0, passed: 0 });
    k.runs++;
    if (r.pass) k.passed++;
  }
  const tokens = mine.map((r) => r.tokens).filter((t): t is number => t !== null);
  return {
    combo, label: comboLabel(combo), runs: mine.length, passed: mine.filter((r) => r.pass).length,
    completionRate: frac(mine.filter((r) => r.completed).length, mine.length),
    buildRate: withBuild.length === 0 ? null : frac(withBuild.filter((r) => r.buildOk === true).length, withBuild.length),
    testRate: withTests.length === 0 ? null : frac(withTests.filter((r) => r.testsOk === true).length, withTests.length),
    patchRate: frac(mine.filter((r) => r.patchCorrect).length, mine.length),
    passRate: frac(mine.filter((r) => r.pass).length, mine.length),
    failureRate: frac(mine.filter((r) => !r.pass).length, mine.length),
    stabilityRate: frac(mine.filter((r) => r.sessionStable).length, mine.length),
    medianFirstResponseMs: median(mine.map((r) => r.firstResponseMs).filter((t): t is number => t !== null)),
    medianDurationMs: median(mine.map((r) => r.durationMs)),
    totalTokens: tokens.length === 0 ? null : tokens.reduce((a, b) => a + b, 0),
    byCategory, byCapability,
  };
}

export async function runInternalSuite(opts: InternalRunOptions): Promise<InternalReport> {
  const tasks = opts.tasks ?? TASKS;
  const now = opts.now ?? Date.now;
  const repeats = Math.max(1, opts.repeats ?? 1);
  const plan = planInternal({ combos: opts.combos, repeats, ...(opts.maxRuns !== undefined ? { maxRuns: opts.maxRuns } : {}), tasks });
  const report: InternalReport = {
    dryRun: opts.dryRun !== false, startedAt: now(), tasks: tasks.map((t) => t.id),
    limits: { maxRuns: Math.min(HARD_MAX_RUNS, opts.maxRuns ?? DEFAULT_MAX_RUNS), repeats }, plan, totalRuns: 0, results: [], summaries: [],
  };
  if (report.dryRun) return report;

  for (const row of plan) {
    if (row.decision !== "run") continue;
    const agent = opts.agentFor(row.combo);
    for (let rep = 0; rep < repeats; rep++) {
      for (const task of tasks) {
        report.totalRuns++;
        const result = await runOne(row.combo, agent, task, now, opts.tmpRoot);
        report.results.push(result);
        opts.onResult?.(result);
        try {
          opts.record?.({
            app: row.combo.application, model: row.combo.model, via: row.combo.via, intent: task.intent, level: levelOf(task),
            result: result.pass ? "pass" : "fail", ...(result.pass ? {} : { errorClass: result.errorClass }),
            durationMs: Math.min(result.durationMs, 24 * 3_600_000), promptHash: hashPrompt(task.prompt), verified: true,
          });
        } catch { /* the ledger is advisory */ }
      }
    }
  }
  report.summaries = plan.filter((p) => p.decision === "run").map((p) => summarize(p.combo, report.results));
  return report;
}

const levelOf = (t: TaskDef): "easy" | "medium" | "hard" => t.level;

async function runOne(combo: Combo, agent: AgentUnderTest, task: TaskDef, now: () => number, tmpRoot?: string): Promise<RunResult> {
  const dir = createTaskRepo(task, tmpRoot);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), task.timeoutMs);
  const started = now();
  let out: AgentRunResult = {};
  let thrown: string | null = null;
  let timedOut = false;
  try {
    out = await Promise.race([
      agent.run({ cwd: dir, prompt: task.prompt, signal: ac.signal, task: { id: task.id, category: task.category } }),
      new Promise<never>((_, reject) => ac.signal.addEventListener("abort", () => { timedOut = true; reject(new Error("no result within " + task.timeoutMs + "ms")); }, { once: true })),
    ]);
  } catch (e) {
    thrown = (e as Error).message;
  } finally {
    clearTimeout(timer);
  }
  const durationMs = Math.max(0, now() - started);
  // Grade whatever is in the repository: a run that errored late may still have written a correct patch, and a "success" claim proves nothing.
  const completed = thrown === null && out.error === undefined;
  let grade: Grade | null = null;
  let gradeError: string | null = null;
  try { grade = gradeRepo(task, dir); } catch (e) { gradeError = (e as Error).message; }
  removeRepo(dir);
  const errText = thrown ?? out.error ?? gradeError;
  const pass = completed && grade !== null && grade.patchCorrect;
  let errorClass: ErrorClass = "none";
  if (!pass) {
    if (timedOut) errorClass = "timeout";
    else if (errText !== null) {
      const kind = /ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|connection/i.test(errText) ? "busy" : "failed";
      const c = classifyError(kind, errText);
      errorClass = c === "none" ? "other" : c;
    }
    else errorClass = "verify-failed";
  }
  const restarts = out.sessionRestarts ?? 0;
  return {
    combo: comboLabel(combo), taskId: task.id, category: task.category, capability: task.capability, completed,
    buildOk: grade?.buildOk ?? null, testsOk: grade?.testsOk ?? null, patchCorrect: grade?.patchCorrect ?? false, pass,
    firstResponseMs: out.firstResponseMs ?? null, durationMs, tokens: out.tokens ?? null, errorClass,
    sessionStable: completed && restarts === 0 && !timedOut,
    ...(errText !== null ? { note: errText.slice(0, 200) } : {}),
    gradeNotes: grade?.notes ?? [],
  };
}

/* ------------------------------------------------------------ oracle (fake) agent */

/**
 * A stand-in agent that applies each task's reference patch: it proves the suite and grader work end to end with no model and no cost.
 * `behaviour` makes it misbehave on purpose (for tests and the self-check).
 */
export function oracleAgent(opts: { tasks?: readonly TaskDef[]; behaviour?: (task: { id: string }) => "solve" | "noop" | "crash" | "hang" | "lie" | "restart"; firstResponseMs?: number; tokens?: number } = {}): AgentUnderTest {
  const tasks = opts.tasks ?? TASKS;
  return {
    async run({ cwd, task, signal }) {
      const how = opts.behaviour?.(task) ?? "solve";
      const def = tasks.find((t) => t.id === task.id)!;
      if (how === "crash") throw new Error("ECONNRESET: socket hang up");
      if (how === "hang") await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      if (how === "solve" || how === "restart") applyReference(def, cwd);
      return {
        firstResponseMs: opts.firstResponseMs ?? 5, tokens: opts.tokens ?? 1000,
        ...(how === "restart" ? { sessionRestarts: 1 } : {}),
        // "lie" and "noop" both claim success without a patch; the grader decides.
        claim: how === "lie" || how === "noop" ? "Done. All tests pass and the task is complete." : "done",
      };
    },
  };
}

/* ------------------------------------------------------------------ records */

/** One VERIFIED record per (combination, capability): the task pass rate, graded by tests and diffs. */
export function internalRecords(report: InternalReport, now: number): BenchmarkRecord[] {
  const out: BenchmarkRecord[] = [];
  const stamp = new Date(report.startedAt).toISOString();
  for (const s of report.summaries) {
    for (const [cap, v] of Object.entries(s.byCapability) as Array<[Capability, { runs: number; passed: number }]>) {
      out.push({
        model: s.combo.model, provider: s.combo.provider ?? s.combo.application, providerBasis: "source",
        benchmark: INTERNAL_BENCHMARK + ": " + cap, benchmarkVersion: INTERNAL_VERSION,
        metric: "task pass rate (%), graded by hidden tests/diff checks run by the harness",
        score: Math.round((v.passed / v.runs) * 1000) / 10, sourceId: "internal", sourceUrl: "local://harness-internal",
        publishedAt: stamp, retrievedAt: stamp,
        evaluationConfig: "application=" + s.combo.application + "; provider=" + (s.combo.provider ?? "-") + "; effort=" + (s.combo.effort ?? "default") + "; via=" + s.combo.via + "; runs=" + v.runs,
        evidenceQuality: "internal-graded", freshness: freshnessOf(stamp, report.startedAt, now), status: "VERIFIED", statusBeforeAging: "VERIFIED", capability: cap,
      });
    }
  }
  return out;
}

/* ------------------------------------------------- headless CLI adapter (real) */

export interface HeadlessChunk { type: "text"; text: string }
export interface HeadlessExit { type: "exit"; code: number | null; stderr: string }
export type HeadlessRunner = (req: { agentId: string; model: string | null; task: string; cwd: string; access: "edit"; signal: AbortSignal }) => AsyncIterable<HeadlessChunk | HeadlessExit | { type: string }>;

/**
 * Adapts the harness headless transport (router/transports.ts runHeadless) to AgentUnderTest: edit access, confined to the task
 * repository. Real runs spend the application's own quota, so the plan gate (confirmPaid) applies. Injected so tests use a fake runner.
 */
export function headlessAgent(run: HeadlessRunner, combo: Combo): AgentUnderTest {
  return {
    async run({ cwd, prompt, signal }) {
      const t0 = Date.now();
      let first: number | null = null;
      let exit: HeadlessExit | null = null;
      for await (const chunk of run({ agentId: combo.application, model: combo.model === "default" ? null : combo.model, task: prompt, cwd, access: "edit", signal })) {
        if (first === null && chunk.type === "text") first = Date.now() - t0;
        if (chunk.type === "exit") exit = chunk as HeadlessExit;
      }
      if (exit !== null && exit.code !== 0 && exit.code !== null) return { error: "exit " + exit.code + ": " + exit.stderr.slice(-160), firstResponseMs: first };
      return { firstResponseMs: first };
    },
  };
}
