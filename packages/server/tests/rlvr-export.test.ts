/** RLVR dataset export: rows, redaction, deterministic leak-free splits, eval decontamination, writer. MOCK fixtures only (no real harness data). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compositeReward, TrajectorySchema, type RewardInput, type Trajectory } from "../src/rlvr/index.js";
import { buildExport, collectEpisodes, ExportRedactor, jaccard, splitOfGroup, writeExport, type ExportRow } from "../src/session/rlvr-export.js";
import type { TaskRecord } from "../src/session/task-state.js";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const pass: RewardInput = { verdict: "pass", verifierSource: "harness", verificationRan: true };
const fail: RewardInput = { verdict: "fail", verifierSource: "harness", verificationRan: true };

function traj(id: string, o: { task?: string; prompt?: string; reward?: RewardInput; app?: string; level?: string; split?: "train" | "heldout"; errorClass?: string; text?: string } = {}): Trajectory {
  const rin = o.reward ?? pass;
  const rb = compositeReward(rin);
  return TrajectorySchema.parse({
    trajectoryId: id, taskId: o.task ?? "task_" + id, attemptId: "att_" + id, promptHash: o.prompt ?? "h_" + id,
    decision: { app: o.app ?? "claude-code", model: "m", level: o.level ?? "medium", via: "acp", intent: "fix", fallbacks: [] },
    verification: { status: rin.verdict, source: rin.verifierSource, ran: rin.verificationRan, testsModified: false, protectedViolations: [], errored: false, ...(o.errorClass !== undefined ? { errorClass: o.errorClass } : {}) },
    reward: { components: rb.components, total: rb.total, unguardedTotal: rb.unguardedTotal, guard: rb.guard },
    ...(o.split !== undefined ? { split: o.split } : {}), ...(o.text !== undefined ? { promptText: o.text } : {}),
    startedAt: NOW - 1000, endedAt: NOW,
  });
}

function task(id: string, request: string, over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    schema: 1, taskId: id, workspace: "C:\\Users\\someone\\proj", request, objective: request, complexity: "low", status: "COMPLETED", createdAt: NOW, updatedAt: NOW,
    attempts: [{ attemptId: "a1", idempotencyKey: "k", executionId: "e", app: "codex", provider: "codex", model: "gpt-x", effort: null, sessionId: null, connectionMethod: "cli", quota: [], promptVersion: "v", promptHash: "pending", state: "COMPLETED", startedAt: NOW, endedAt: NOW, failure: null, leaseFence: 1 }],
    events: [], completed: [], remaining: [], fileChanges: [], tests: [], fallbacks: [], finalVerification: { status: "pass", command: "npm test", detail: "", at: NOW }, note: null, ...over,
  } as TaskRecord;
}

const build = (trajectories: Trajectory[], tasks: TaskRecord[], opts = {}) => buildExport({ outcomes: [], tasks, trajectories }, { now: NOW, origin: "mock", ...opts });
const allRows = (r: ReturnType<typeof build>): ExportRow[] => [...r.files.values()].flat();

describe("redaction", () => {
  it("removes emails, home paths, absolute paths, tokens and secret assignments, and counts them", () => {
    const r = new ExportRedactor();
    const out = r.redact("mail me at jane.doe@example.com, repo C:\\Users\\jane\\code\\app\\src\\a.ts and /home/jane/work/x.py, ip 10.1.2.3, " +
      "api_key=abcd1234efgh5678 and sk-abcdefghijklmnop123456 and ghp_abcdefghijklmnopqrstuvwxyz123456 token " + "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8");
    expect(out).not.toMatch(/jane|example\.com|abcd1234|sk-abcdef|ghp_|10\.1\.2\.3|a1b2c3d4e5f6/);
    expect(out).toContain("<EMAIL>");
    expect(out).toContain("<HOME>");
    expect(r.counts["email"]).toBe(1);
    expect(r.counts["ip"]).toBe(1);
  });
  it("leaves ordinary relative paths, urls and prose alone", () => {
    const r = new ExportRedactor();
    const text = "Fix src/auth/login.ts, see https://example.org/docs/a/b and run npm test";
    expect(r.redact(text)).toBe(text);
  });
});

describe("rows", () => {
  const T = [task("task_a", "Fix the login bug in src/auth/login.ts for jane@example.com")];
  it("a verified pass becomes a routing_sft row and a reward row, with the request redacted", () => {
    const r = build([traj("a", { task: "task_a", prompt: "pa" })], T);
    const rows = allRows(r);
    const sft = rows.find((x) => x.kind === "routing_sft")!;
    expect(JSON.stringify(sft)).not.toContain("jane@example.com");
    const msgs = sft["messages"] as Array<{ role: string; content: string }>;
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
    expect(JSON.parse(msgs[2]!.content)).toEqual({ intent: "fix", level: "medium", app: "claude-code" });
    expect(sft["verified"]).toBe(true);
    expect(rows.some((x) => x.kind === "reward")).toBe(true);
    expect(r.report.redaction["email"]).toBeGreaterThan(0);
  });
  it("a failure gives a reward row but no SFT row; infrastructure failures and guard trips never become training rows", () => {
    const r = build([
      traj("f", { task: "task_a", prompt: "pa", reward: fail }),
      traj("q", { task: "task_a", prompt: "pa", reward: fail, errorClass: "quota" }),
      traj("g", { task: "task_a", prompt: "pa", reward: { ...pass, testsModified: true } }),
    ], T);
    const rows = allRows(r);
    expect(rows.filter((x) => x.kind === "routing_sft")).toHaveLength(0);
    const rw = rows.filter((x) => x.kind === "reward");
    expect(rw).toHaveLength(2); // fail + guard-tripped (reward 0, flagged); quota excluded
    expect(rw.find((x) => x["guard_tripped"] === true)!["reward"]).toBe(0);
    expect(r.report.dropped["infrastructure-failure"]).toBe(1);
    expect(r.report.dropped["guard-tripped"]).toBe(1);
  });
  it("builds a preference pair only between a verified pass and a different, clearly worse decision", () => {
    const ts = [task("task_a", "Fix the login bug"), task("task_b", "Fix the login bug")];
    const r = build([
      traj("good", { task: "task_a", prompt: "pa", app: "claude-code" }),
      traj("bad", { task: "task_b", prompt: "pa", app: "aider", reward: fail }),
      traj("same", { task: "task_c", prompt: "pa", app: "claude-code", reward: fail }),
    ], ts);
    const pf = allRows(r).filter((x) => x.kind === "preference");
    expect(pf).toHaveLength(1);
    expect(JSON.parse(pf[0]!["chosen"] as string).app).toBe("claude-code");
    expect(JSON.parse(pf[0]!["rejected"] as string).app).toBe("aider");
    expect(pf[0]!["margin"] as number).toBeGreaterThanOrEqual(0.2);
  });
  it("derives a weaker routing_sft row from a task with a verified final pass and no trajectory", () => {
    const r = build([], [task("task_t", "Add a dark mode toggle to settings.tsx")]);
    const rows = allRows(r);
    expect(rows).toHaveLength(1);
    expect(rows[0]!["source"]).toBe("task_state");
    expect(JSON.parse((rows[0]!["messages"] as Array<{ content: string }>)[2]!.content)).toEqual({ intent: "implement", level: "easy", app: "codex" });
    expect(collectEpisodes({ tasks: [task("t", "x", { finalVerification: { status: "fail", command: null, detail: "", at: 1 } })], trajectories: [] })).toHaveLength(0);
  });
  it("an empty store gives an honest warning and no files", () => {
    const r = build([], []);
    expect(r.files.size).toBe(0);
    expect(r.report.warnings.join(" ")).toMatch(/No trajectories/);
  });
});

describe("splits", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => traj("t" + i, { task: "task_" + i, prompt: "p" + (i % 40) }));
  const tasks = (n: number) => Array.from({ length: n }, (_, i) => task("task_" + i, "Fix bug number " + (i % 40) + " in module m" + (i % 40)));

  it("is deterministic, and all rows sharing a task or prompt hash share one split (no leakage)", () => {
    const a = build(many(200), tasks(200));
    const b = build(many(200), tasks(200));
    expect(a.report.datasetId).toBe(b.report.datasetId);
    expect(build(many(200), tasks(200), { now: 1 }).report.datasetId).toBe(a.report.datasetId);
    expect(build(many(200), tasks(200), { salt: "other" }).report.datasetId).not.toBe(a.report.datasetId);
    const byPrompt = new Map<string, Set<string>>();
    for (const r of allRows(a).filter((x) => x.kind === "reward")) {
      const s = byPrompt.get(r["request"] as string) ?? new Set<string>();
      s.add(r.split);
      byPrompt.set(r["request"] as string, s);
    }
    for (const s of byPrompt.values()) expect(s.size).toBe(1);
  });
  it("a trajectory flagged heldout forces its whole group into heldout", () => {
    const ts = [task("task_a", "Fix X"), task("task_b", "Fix X")];
    const r = build([traj("a", { task: "task_a", prompt: "same", split: "heldout" }), traj("b", { task: "task_b", prompt: "same" })], ts);
    expect(allRows(r).length).toBeGreaterThan(0);
    expect(allRows(r).every((x) => x.split === "heldout")).toBe(true);
  });
  it("drops episodes that match a held-out evaluation request (near duplicate)", () => {
    const r = build([traj("a", { task: "task_a", prompt: "pa" })], [task("task_a", "Fix the login bug in src/auth/login.ts where the session expires for users who stay signed in please")],
      { evalRequests: ["Fix the login bug in src/auth/login.ts where the session expires for users who stay signed in"] });
    expect(allRows(r)).toHaveLength(0);
    expect(r.report.dropped["matches-held-out-eval-request"]).toBe(1);
  });
  it("splitOfGroup respects the fractions roughly", () => {
    let held = 0;
    for (let i = 0; i < 2000; i++) if (splitOfGroup("g" + i, { salt: "s", devFraction: 0.1, heldoutFraction: 0.1 }) === "heldout") held++;
    expect(held).toBeGreaterThan(140);
    expect(held).toBeLessThan(260);
    expect(jaccard("a b c", "a b c d")).toBeCloseTo(0.75);
  });
});

describe("writer", () => {
  it("writes files plus manifest.json with matching row counts, and refuses a git checkout", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-export-"));
    const r = build([traj("a", { task: "task_a", prompt: "pa" })], [task("task_a", "Fix the login bug")]);
    const out = writeExport(path.join(dir, "out"), r);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf-8")) as { files: Array<{ name: string; rows: number }>; origin: string };
    expect(manifest.origin).toBe("mock");
    expect(manifest.files.length).toBeGreaterThan(0);
    for (const f of manifest.files) expect(fs.readFileSync(path.join(out, f.name), "utf-8").trim().split("\n")).toHaveLength(f.rows);
    fs.mkdirSync(path.join(dir, "repo", ".git"), { recursive: true });
    expect(() => writeExport(path.join(dir, "repo", "out"), r)).toThrow(/git repository/);
  });
});
