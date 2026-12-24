/**
 * The harness's own verification (router/verify.ts, router/task-report.ts, outcomes/turn-scope.ts, session/verify-turn.ts):
 * detection for every ecosystem, the permission integration (approval vs auto), timeout and abort, redaction, the repair loop,
 * the ledger fields and reliability weights, and the task report text. See docs/engineering/VERIFICATION.md.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PermissionEngine, bashTool, type PermissionMode } from "@harness-studio/harness";
import { aggregate } from "../src/performance/aggregate.js";
import { OutcomeLedger, computeReliability, settleTurnOutcomes, runInTurnOutcomes, currentTurnOutcomes, type Outcome } from "../src/outcomes/index.js";
import { buildTaskReport } from "../src/router/task-report.js";
import {
  DEFAULT_VERIFY_TIMEOUT_MS, TAIL_CHARS, detectVerifyCommand, harnessExec, readVerifySettings, redactedTail, repairPrompt, runVerification, validateVerifyCommand, validateVerifyTimeout, verifyAndRepair,
  type ExecFn, type VerifyCommand, type VerifyResult,
} from "../src/router/verify.js";
import { changedFilesSince } from "../src/session/verify-turn.js";

const roots: string[] = [];
const mk = (files: Record<string, string> = {}): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-test-"));
  roots.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
};
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "x", scripts });
const win = process.platform === "win32";

describe("detection: every ecosystem, in order", () => {
  const table: Array<{ name: string; files: Record<string, string>; expect: { command: string; source: string } | null }> = [
    { name: "npm test", files: { "package.json": pkg({ test: "vitest run", build: "tsc" }) }, expect: { command: "npm test", source: "package.json: test" } },
    { name: "the npm default 'no test specified' stub is not a test", files: { "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1', build: "tsc -b" }) }, expect: { command: "npm run build", source: "package.json: build" } },
    { name: "typecheck before build", files: { "package.json": pkg({ build: "x", typecheck: "tsc --noEmit", lint: "eslint ." }) }, expect: { command: "npm run typecheck", source: "package.json: typecheck" } },
    { name: "tsc script counts as the typecheck", files: { "package.json": pkg({ tsc: "tsc --noEmit", lint: "x" }) }, expect: { command: "npm run tsc", source: "package.json: typecheck (tsc)" } },
    { name: "build before lint", files: { "package.json": pkg({ lint: "eslint .", build: "vite build" }) }, expect: { command: "npm run build", source: "package.json: build" } },
    { name: "lint last", files: { "package.json": pkg({ lint: "eslint ." }) }, expect: { command: "npm run lint", source: "package.json: lint" } },
    { name: "pnpm by its lockfile", files: { "package.json": pkg({ test: "x" }), "pnpm-lock.yaml": "" }, expect: { command: "pnpm test", source: "package.json: test" } },
    { name: "yarn by its lockfile", files: { "package.json": pkg({ build: "x" }), "yarn.lock": "" }, expect: { command: "yarn run build", source: "package.json: build" } },
    { name: "package.json without a usable script falls through to the next ecosystem", files: { "package.json": pkg({ start: "node ." }), "go.mod": "module x" }, expect: { command: "go test ./...", source: "go.mod" } },
    { name: "broken package.json is skipped", files: { "package.json": "{nope", "Cargo.toml": "[package]" }, expect: { command: "cargo test", source: "Cargo.toml" } },
    { name: "pytest.ini", files: { "pytest.ini": "[pytest]" }, expect: { command: "python -m pytest -q", source: "pytest" } },
    { name: "tox.ini", files: { "tox.ini": "[tox]" }, expect: { command: "python -m pytest -q", source: "pytest" } },
    { name: "pyproject.toml", files: { "pyproject.toml": "[project]\nname='x'" }, expect: { command: "python -m pytest -q", source: "pytest" } },
    { name: "Cargo.toml", files: { "Cargo.toml": "[package]" }, expect: { command: "cargo test", source: "Cargo.toml" } },
    { name: "go.mod", files: { "go.mod": "module x" }, expect: { command: "go test ./...", source: "go.mod" } },
    { name: "Makefile with a test target", files: { Makefile: "build:\n\tx\ntest:\n\ty\n" }, expect: { command: "make test", source: "Makefile: test target" } },
    { name: "Makefile without a test target is not used", files: { Makefile: "build:\n\tx\n" }, expect: null },
    { name: "Gradle wrapper", files: { [win ? "gradlew.bat" : "gradlew"]: "" }, expect: { command: win ? "gradlew.bat test" : "./gradlew test", source: "Gradle wrapper" } },
    { name: "Maven wrapper", files: { [win ? "mvnw.cmd" : "mvnw"]: "" }, expect: { command: win ? "mvnw.cmd test" : "./mvnw test", source: "Maven wrapper" } },
    { name: "an empty folder has none", files: {}, expect: null },
  ];
  for (const row of table) {
    it(row.name, () => {
      expect(detectVerifyCommand(mk(row.files))).toEqual(row.expect);
    });
  }

  it("the user's override wins over everything else", () => {
    const dir = mk({ "package.json": pkg({ test: "x" }) });
    expect(detectVerifyCommand(dir, { override: "make check" })).toEqual({ command: "make check", source: "override" });
    // Node's own test runner needs no package.json; a test file of something else is no sign of it.
    expect(detectVerifyCommand(mk({ "tests/api.test.js": "const test = require('node:test');" }))).toEqual({ command: "node --test", source: "node:test files" });
    expect(detectVerifyCommand(mk({ "tests/api.test.mjs": 'import test from "node:test";', "go.mod": "module x" }))?.command).toBe("go test ./...");
    expect(detectVerifyCommand(mk({ "tests/api.test.js": "import { test } from 'vitest';" }))).toBeNull();
  });

  it("an invalid override is ignored, not run", () => {
    const dir = mk({ "package.json": pkg({ test: "x" }) });
    expect(detectVerifyCommand(dir, { override: "echo a\nrm -rf x" })?.source).toBe("package.json: test");
    expect(validateVerifyCommand("")).toBeNull();
    expect(validateVerifyCommand("a".repeat(501))).toBeNull();
    expect(validateVerifyCommand(42)).toBeNull();
    expect(validateVerifyCommand("  npm run check  ")).toBe("npm run check");
    expect(validateVerifyTimeout(500)).toBeNull();
    expect(validateVerifyTimeout(180_000)).toBe(180_000);
    expect(validateVerifyTimeout("5")).toBeNull();
  });
});

describe("the override setting: the folder's settings or the user's", () => {
  const home = () => mk();
  it("the folder's .harness/settings.json, when the folder is trusted; the user's otherwise", () => {
    const ws = mk({ ".harness/settings.json": JSON.stringify({ verifyCommand: "npm run project-check", verifyTimeoutMs: 5000 }) });
    const h = mk({ ".harness/settings.json": JSON.stringify({ verifyCommand: "npm run user-check" }) });
    expect(readVerifySettings(ws, h, { projectTrusted: true })).toMatchObject({ command: "npm run project-check", timeoutMs: 5000 });
    expect(readVerifySettings(ws, h, { projectTrusted: false })).toMatchObject({ command: "npm run user-check", timeoutMs: DEFAULT_VERIFY_TIMEOUT_MS });
  });
  it("the user's per-workspace map beats the user's global command", () => {
    const ws = mk();
    const h = mk({ ".harness/settings.json": JSON.stringify({ verifyCommand: "global", verifyCommands: { [ws]: "per-workspace" } }) });
    expect(readVerifySettings(ws, h).command).toBe("per-workspace");
  });
  it("a bad value is ignored with a note", () => {
    const ws = mk({ ".harness/settings.json": JSON.stringify({ verifyCommand: "a\nb", verifyTimeoutMs: 3 }) });
    const s = readVerifySettings(ws, home());
    expect(s.command).toBeNull();
    expect(s.timeoutMs).toBe(DEFAULT_VERIFY_TIMEOUT_MS);
    expect(s.notes.length).toBe(2);
  });
  it("no settings at all: no command, the default timeout of 180 s", () => {
    expect(readVerifySettings(mk(), home())).toEqual({ command: null, timeoutMs: 180_000, notes: [] });
  });
});

const cmd = (command: string): VerifyCommand => ({ command, source: "override" });
const NODE_OK = 'node -e "console.log(1)"';

describe("running through the harness's own Bash tool behind its permission engine", () => {
  const engine = (ws: string, mode: PermissionMode) => new PermissionEngine({ workspaceRoot: ws, mode, sessionId: "s", loadPersistedRules: false, headlessAutoDeny: false });

  it("an auto mode runs it with no approval asked", async () => {
    const ws = mk();
    for (const mode of ["auto", "bypass"] as const) {
      const e = engine(ws, mode);
      const r = await runVerification({ command: cmd(NODE_OK), cwd: ws, exec: harnessExec(e, bashTool, ws), timeoutMs: 20_000 });
      expect(e.pendingRequests()).toEqual([]);
      expect(r).toMatchObject({ status: "pass", exitCode: 0 });
      expect(r.tail).toContain("1");
    }
  }, 60_000);

  it("a mode that needs approval asks through the same approval flow, and runs only after it is allowed", async () => {
    const ws = mk();
    const e = engine(ws, "default");
    const asked: string[] = [];
    e.onRequest = (req) => asked.push(req.toolName + ":" + String((req.input as { command: string }).command));
    const running = runVerification({ command: cmd(NODE_OK), cwd: ws, exec: harnessExec(e, bashTool, ws), timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(e.pendingRequests().length).toBe(1);
    expect(asked).toEqual(["Bash:" + NODE_OK]);
    e.resolve({ requestId: e.pendingRequests()[0]!.requestId, decision: "allow_once" });
    expect(await running).toMatchObject({ status: "pass", exitCode: 0 });
  }, 60_000);

  it("a refusal (the user says no) means it never ran: unverified, not failed", async () => {
    const ws = mk();
    const e = engine(ws, "default");
    const running = runVerification({ command: cmd(NODE_OK), cwd: ws, exec: harnessExec(e, bashTool, ws), timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 100));
    e.resolve({ requestId: e.pendingRequests()[0]!.requestId, decision: "deny", feedback: "no thanks" });
    const r = await running;
    expect(r.status).toBe("unverified");
    expect(r.reason).toContain("not allowed to run");
    expect(r.tail).toBe("");
  }, 60_000);

  it("plan mode refuses it outright (nothing to verify there)", async () => {
    const ws = mk();
    const r = await runVerification({ command: cmd('node -e "process.exit(0)"'), cwd: ws, exec: harnessExec(engine(ws, "plan"), bashTool, ws), timeoutMs: 20_000 });
    expect(r.status).toBe("unverified");
  }, 30_000);

  it("a failing command is a fail with its exit code and output tail", async () => {
    const ws = mk();
    const r = await runVerification({ command: cmd("node -e \"console.error('boom');process.exit(3)\""), cwd: ws, exec: harnessExec(engine(ws, "bypass"), bashTool, ws), timeoutMs: 20_000 });
    expect(r).toMatchObject({ status: "fail", exitCode: 3 });
    expect(r.tail).toContain("boom");
    expect(repairPrompt(r)).toMatch(/^Verification failed: node .* exit 3: [\s\S]*boom[\s\S]*\. Fix it\.$/);
  }, 30_000);

  it("runs in the workspace", async () => {
    const ws = mk({ "marker.txt": "here" });
    const r = await runVerification({ command: cmd("node -e \"console.log(require('fs').readFileSync('marker.txt','utf8'))\""), cwd: ws, exec: harnessExec(engine(ws, "bypass"), bashTool, ws), timeoutMs: 20_000 });
    expect(r.tail).toContain("here");
  }, 30_000);
});

describe("hard timeout and abort", () => {
  const SLEEP = 'node -e "setTimeout(()=>{},60000)"';
  const bypass = (ws: string) => new PermissionEngine({ workspaceRoot: ws, mode: "bypass", sessionId: "s", loadPersistedRules: false });

  it("a command that overruns its timeout is stopped and reported as a timeout failure", async () => {
    const ws = mk();
    const started = Date.now();
    const r = await runVerification({ command: cmd(SLEEP), cwd: ws, exec: harnessExec(bypass(ws), bashTool, ws), timeoutMs: 1_000 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(r).toMatchObject({ status: "fail", timedOut: true, exitCode: null });
    expect(r.reason).toContain("timed out after 1s");
    expect(repairPrompt(r)).toContain("timed out");
  }, 30_000);

  it("abort stops it and says so: unverified, never a verdict on the work", async () => {
    const ws = mk();
    const c = new AbortController();
    setTimeout(() => c.abort(), 400);
    const started = Date.now();
    const r = await runVerification({ command: cmd(SLEEP), cwd: ws, exec: harnessExec(bypass(ws), bashTool, ws), timeoutMs: 60_000, signal: c.signal });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(r).toMatchObject({ status: "unverified", aborted: true });
  }, 30_000);

  it("an already-aborted signal reaches the command as aborted", async () => {
    let sawAborted = false;
    const exec: ExecFn = async (_c, o) => { sawAborted = o.signal.aborted; return { text: "", exitCode: 0 }; };
    const c = new AbortController();
    c.abort();
    const r = await runVerification({ command: cmd("x"), cwd: ".", exec, signal: c.signal });
    expect(sawAborted).toBe(true);
    expect(r.status).toBe("unverified");
  });

  it("an exec that throws is unverified with a reason, never a crash", async () => {
    const r = await runVerification({ command: cmd("x"), cwd: ".", exec: async () => { throw new Error("spawn EPERM"); } });
    expect(r.status).toBe("unverified");
    expect(r.reason).toContain("spawn EPERM");
  });
});

describe("output tail: last 4000 chars, secret shapes removed", () => {
  it("keeps only the tail", () => {
    const t = redactedTail("a".repeat(10_000) + "END");
    expect(t.length).toBeLessThanOrEqual(TAIL_CHARS + 1);
    expect(t.endsWith("END")).toBe(true);
    expect(t.startsWith("…")).toBe(true);
  });
  it("redacts keys, bearer tokens and assignments before anything is stored or shown", async () => {
    const dirty = ["ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", "Authorization: Bearer abcdefghijklmnop1234567890", "password=hunter2hunter2"].join("\n");
    const r = await runVerification({ command: cmd("x"), cwd: ".", exec: async () => ({ text: dirty, exitCode: 1 }) });
    expect(r.tail).not.toContain("sk-ant-api03");
    expect(r.tail).not.toContain("abcdefghijklmnop1234567890");
    expect(r.tail).not.toContain("hunter2");
    expect(r.status).toBe("fail");
  });
});

const res = (over: Partial<VerifyResult>): VerifyResult => ({ status: "fail", command: "npm test", source: "package.json: test", exitCode: 1, durationMs: 1200, tail: "1 failed", timedOut: false, aborted: false, ...over });
const PASS = res({ status: "pass", exitCode: 0, tail: "ok" });

describe("the repair loop", () => {
  it("fail, repair, pass: one repair round, the model is told the failure", async () => {
    const results = [res({}), PASS];
    const prompts: string[] = [];
    const out = await verifyAndRepair({ detect: () => cmd("npm test"), run: async () => results.shift()!, repair: async (p) => { prompts.push(p); return true; } });
    expect(out.final.status).toBe("pass");
    expect(out.repairRounds).toBe(1);
    expect(out.runs.length).toBe(2);
    expect(prompts).toEqual(["Verification failed: npm test exit 1: 1 failed. Fix it."]);
  });

  it("fail twice then still failing: stops after 2 repair rounds (3 verifications)", async () => {
    let runs = 0;
    let repairs = 0;
    const out = await verifyAndRepair({ detect: () => cmd("npm test"), run: async () => { runs++; return res({}); }, repair: async () => { repairs++; return true; } });
    expect(out.final.status).toBe("fail");
    expect(out.repairRounds).toBe(2);
    expect({ runs, repairs }).toEqual({ runs: 3, repairs: 2 });
  });

  it("no command: unverified, said plainly, the model is not asked anything", async () => {
    let repairs = 0;
    const out = await verifyAndRepair({ detect: () => null, run: async () => PASS, repair: async () => { repairs++; return true; } });
    expect(out.final.status).toBe("unverified");
    expect(out.final.command).toBeNull();
    expect(out.final.reason).toContain("no verification command found");
    expect(out.repairRounds).toBe(0);
    expect(repairs).toBe(0);
  });

  it("an unverified run (denied, aborted) is not repaired", async () => {
    let repairs = 0;
    const out = await verifyAndRepair({ detect: () => cmd("x"), run: async () => res({ status: "unverified", exitCode: null }), repair: async () => { repairs++; return true; } });
    expect(out.final.status).toBe("unverified");
    expect(repairs).toBe(0);
  });

  it("stops when the repair turn did not complete or the run was aborted", async () => {
    const out = await verifyAndRepair({ detect: () => cmd("x"), run: async () => res({}), repair: async () => false });
    expect(out.repairRounds).toBe(1);
    expect(out.runs.length).toBe(1);
    const c = new AbortController();
    const out2 = await verifyAndRepair({ detect: () => cmd("x"), run: async () => { c.abort(); return res({}); }, repair: async () => true, signal: c.signal });
    expect(out2.repairRounds).toBe(0);
  });
});

describe("changed files from the harness's checkpoints", () => {
  const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
  it("lists files created, modified and deleted since the turn began, and ignores a rewrite with the same bytes", () => {
    const ws = mk({ "keep.txt": "same", "mod.txt": "new", "src/new.ts": "x" });
    const abs = (r: string) => path.join(ws, r).split("\\").join("/");
    const manifest = JSON.stringify({ files: [
      { path: abs("src/new.ts"), absent: true },
      { path: abs("mod.txt"), sha256: sha("old") },
      { path: abs("gone.txt"), sha256: sha("was here") },
      { path: abs("keep.txt"), sha256: sha("same") },
    ] });
    const rows = [{ ckpt_id: "t1", manifest_json: manifest }];
    expect(changedFilesSince(new Map(), rows, ws)).toEqual([
      { path: "src/new.ts", change: "created" }, { path: "mod.txt", change: "modified" }, { path: "gone.txt", change: "deleted" },
    ]);
    // Already there before the turn: nothing new.
    expect(changedFilesSince(new Map([["t1", manifest]]), rows, ws)).toEqual([]);
  });
});

describe("the outcome ledger: verified field and reliability weights", () => {
  const base = { app: "codex", model: "m", via: "cli-text", intent: "fix", level: "medium", durationMs: 5 } as const;
  const T = Date.UTC(2026, 10, 9);

  it("verified is optional: old rows and plain POSTs work, and a verified row keeps it", () => {
    const l = new OutcomeLedger(null, () => T);
    expect(l.record({ ...base, result: "pass" }).verified).toBeUndefined();
    expect(l.record({ ...base, result: "pass", verified: true }).verified).toBe(true);
    expect(l.record({ ...base, result: "pass", verified: false }).verified).toBe(false);
    expect(l.record({ ...base, result: "fail", errorClass: "verify-failed", verified: true })).toMatchObject({ outcome: -1, errorClass: "verify-failed", verified: true });
    expect(l.triageRows().map((r) => r.verified)).toEqual([undefined, true, false, true]);
    expect(() => l.record({ ...base, result: "pass", verified: "yes" as never })).toThrow();
  });

  it("is persisted and reloaded", () => {
    const dir = mk();
    const l = OutcomeLedger.inDataDir(dir, () => T);
    l.record({ ...base, result: "pass", verified: false });
    expect(OutcomeLedger.inDataDir(dir, () => T).list()[0]!.verified).toBe(false);
  });

  it("an unverified pass weighs 0.5, a verified pass and an old pass 1", () => {
    const score = (verified?: boolean) => {
      const l = new OutcomeLedger(null, () => T);
      l.record({ ...base, result: "pass", ...(verified !== undefined ? { verified } : {}) });
      return { s: l.scoreFor("codex", "m", "medium")!, n: l.reliability()[0]!.effectiveN };
    };
    expect(score(true)).toEqual({ s: 0.6, n: 1 });
    expect(score(undefined)).toEqual({ s: 0.6, n: 1 });
    const u = score(false);
    expect(u.n).toBe(0.5);
    expect(u.s).toBeCloseTo((0.5 + 4 * 0.5) / (0.5 + 4), 3);
    expect(u.s).toBeLessThan(0.6);
    // A verified fail is a full failure.
    const l = new OutcomeLedger(null, () => T);
    l.record({ ...base, result: "fail", errorClass: "verify-failed", verified: true });
    expect(l.reliability()[0]!.effectiveN).toBe(1);
  });

  it("computeReliability and the performance aggregate carry the field without choking", () => {
    const rows: Outcome[] = [
      { id: "1", at: T, ...base, result: "pass", outcome: 1, errorClass: "none", verified: false },
      { id: "2", at: T, ...base, result: "fail", outcome: -1, errorClass: "verify-failed", verified: true },
    ];
    expect(computeReliability(rows, T).rows[0]).toMatchObject({ passes: 1, fails: 1, effectiveN: 1.5 });
    const agg = aggregate(rows, T);
    expect(JSON.stringify(agg)).toContain("verify-failed");
  });
});

describe("a routed turn's pass waits for the harness's verdict (turn-scope)", () => {
  const row = { app: "codex", model: "m", via: "cli-text", intent: "fix", level: "medium", result: "pass", errorClass: "none", durationMs: 5 } as const;
  const settle = (kind: "none" | "pass" | "unverified" | "fail") => {
    const l = new OutcomeLedger(null);
    const scope = { held: [{ ...row }] };
    settleTurnOutcomes(scope, l, { kind });
    return l.list();
  };
  it("none: written as the router saw it; pass: verified; unverified: pass, verified false; fail: verify-failed", () => {
    expect(settle("none")[0]).toMatchObject({ result: "pass" });
    expect(settle("none")[0]!.verified).toBeUndefined();
    expect(settle("pass")[0]).toMatchObject({ result: "pass", outcome: 1, errorClass: "none", verified: true });
    expect(settle("unverified")[0]).toMatchObject({ result: "pass", outcome: 1, verified: false });
    expect(settle("fail")[0]).toMatchObject({ result: "fail", outcome: -1, errorClass: "verify-failed", verified: true });
  });
  it("a verdict with nothing parked still records the fallback row; nothing is written twice", () => {
    const l = new OutcomeLedger(null);
    const scope = { held: [] as never[] };
    settleTurnOutcomes(scope, l, { kind: "fail" }, { ...row });
    settleTurnOutcomes(scope, l, { kind: "none" });
    expect(l.count()).toBe(1);
  });
  it("the scope follows the async flow of the turn", async () => {
    expect(currentTurnOutcomes()).toBeUndefined();
    await runInTurnOutcomes(async (scope) => {
      await new Promise((r) => setTimeout(r, 5));
      expect(currentTurnOutcomes()).toBe(scope);
    });
  });
});

describe("the task report", () => {
  const input = { title: "Fix: login bug", app: "codex", model: "a-1", effort: "high", level: "medium", mode: "native", files: [{ path: "src/a.ts", change: "modified" as const }, { path: "hello.txt", change: "created" as const }], verification: PASS, repairRounds: 0, maxRepairRounds: 2, handoffs: [] };

  it("says session, app/model/effort/level, files, verification, repairs and handoffs", () => {
    const t = buildTaskReport(input);
    expect(t).toContain("**Task report**");
    expect(t).toContain("Session: Fix: login bug");
    expect(t).toContain("codex / a-1 · effort high · level medium · native");
    expect(t).toContain("Files changed (2: modified src/a.ts; created hello.txt)");
    expect(t).toContain("Verification: PASS: `npm test` exit 0 (1.2s), from package.json: test");
    expect(t).toContain("Repair rounds: 0 of 2");
    expect(t).toContain("Handoffs: none");
  });
  it("is deterministic: the same input gives the same text", () => {
    expect(buildTaskReport(input)).toBe(buildTaskReport({ ...input }));
  });
  it("a failure carries its tail; a timeout says so; handoffs and repair rounds are listed", () => {
    const t = buildTaskReport({ ...input, verification: res({ tail: "AssertionError: x" }), repairRounds: 2, handoffs: [{ from: "gemini-cli/b-1", reason: "limit: QUOTA_EXHAUSTED: usage limit" }] });
    expect(t).toContain("Verification: FAIL: `npm test` exit 1");
    expect(t).toContain("AssertionError: x");
    expect(t).toContain("Repair rounds: 2 of 2");
    expect(t).toContain("Handoffs: gemini-cli/b-1 (limit: QUOTA_EXHAUSTED: usage limit) → codex/a-1");
    expect(buildTaskReport({ ...input, verification: res({ timedOut: true, exitCode: null, reason: "timed out after 180s" }) })).toContain("timed out (timed out after 180s)");
  });
  it("unverified says why, plainly", () => {
    const t = buildTaskReport({ ...input, verification: { ...PASS, status: "unverified", command: null, source: null, exitCode: null, reason: "no verification command found in this project" } });
    expect(t).toContain("Verification: UNVERIFIED: no verification command found in this project");
  });
  it("secrets never appear in the report", () => {
    const t = buildTaskReport({ ...input, title: "Fix with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", verification: res({ tail: "TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789ab\nBearer abcdefghijklmnop1234567890" }) });
    expect(t).not.toContain("sk-ant-api03");
    expect(t).not.toContain("ghp_abcdefghijkl");
    expect(t).not.toContain("abcdefghijklmnop1234567890");
  });
  it("a long file list is cut with a count", () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: "f" + i + ".ts", change: "created" as const }));
    expect(buildTaskReport({ ...input, files })).toContain("and 25 more");
  });
});
