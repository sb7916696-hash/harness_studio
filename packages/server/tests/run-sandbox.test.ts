/**
 * Per-task isolation (run-sandbox.ts): unique harness-owned directories, safe disposal, and the
 * session policy that keeps a harness call from resuming the user's sessions.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS } from "../src/agents.js";
import { loadCatalog } from "../src/router/cli-catalog.js";
import { waysFromHelp } from "../src/router/connect.js";
import { assertFreshSession, createRunSandbox, ephemeralArgs, forbiddenIn, removeSandboxDir, sessionPolicy, sweepStaleSandboxes } from "../src/router/run-sandbox.js";

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "sbx-root-"));

describe("createRunSandbox", () => {
  it("gives every task its own directory, also for concurrent tasks with the same id", () => {
    const r = root();
    const boxes = Array.from({ length: 20 }, () => createRunSandbox({ taskId: "same", agentId: "opencode", root: r }));
    expect(new Set(boxes.map((b) => b.dir)).size).toBe(20);
    const schemas = boxes.map((b) => b.schemaFile({ type: "object" }));
    expect(new Set(schemas).size).toBe(20);
    for (const b of boxes) {
      expect(path.dirname(b.dir)).toBe(r);
      expect(fs.statSync(b.scratch).isDirectory()).toBe(true);
      expect(JSON.parse(fs.readFileSync(b.path("record.json"), "utf8"))).toMatchObject({ taskId: "same", agentId: "opencode" });
    }
    boxes.forEach((b) => b.dispose());
  });

  it("numbers schema files per sandbox and keeps them inside it", () => {
    const b = createRunSandbox({ taskId: "t", agentId: "codex", root: root() });
    const a1 = b.schemaFile({ a: 1 });
    const a2 = b.schemaFile({ a: 2 });
    expect(a1).not.toBe(a2);
    expect(a1.startsWith(b.dir + path.sep)).toBe(true);
    expect(JSON.parse(fs.readFileSync(a2, "utf8"))).toEqual({ a: 2 });
    b.dispose();
  });

  it("refuses paths that leave the sandbox", () => {
    const b = createRunSandbox({ taskId: "t", agentId: "x", root: root() });
    expect(() => b.path("../outside")).toThrow();
    expect(() => b.path(path.resolve("/etc/passwd"))).toThrow();
    expect(() => b.write("a/../../escape.txt", "x")).toThrow();
    expect(b.write("sub/ok.txt", "x")).toBe(path.join(b.dir, "sub", "ok.txt"));
    b.dispose();
  });

  it("dispose removes only its own directory, is idempotent, and leaves siblings and the root", () => {
    const r = root();
    const keep = path.join(r, "user-file.txt");
    fs.writeFileSync(keep, "mine");
    const a = createRunSandbox({ taskId: "a", agentId: "opencode", root: r });
    const b = createRunSandbox({ taskId: "b", agentId: "opencode", root: r });
    a.env();
    a.dispose();
    a.dispose();
    expect(fs.existsSync(a.dir)).toBe(false);
    expect(fs.existsSync(b.dir)).toBe(true);
    expect(fs.readFileSync(keep, "utf8")).toBe("mine");
    expect(a.disposed).toBe(true);
    expect(() => a.path("x")).toThrow(/disposed/);
    b.dispose();
    expect(fs.existsSync(r)).toBe(true);
  });

  it("refuses to delete anything outside its root or without its marker", () => {
    const r = root();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-outside-"));
    fs.writeFileSync(path.join(outside, "precious.txt"), "keep");
    expect(() => removeSandboxDir(r, outside)).toThrow(/Refusing/);
    expect(() => removeSandboxDir(r, r)).toThrow(/Refusing/);
    expect(() => removeSandboxDir(r, path.join(r, "..", path.basename(outside)))).toThrow(/Refusing/);
    const unmarked = path.join(r, "someone-elses");
    fs.mkdirSync(unmarked);
    fs.writeFileSync(path.join(unmarked, "f"), "x");
    expect(() => removeSandboxDir(r, unmarked)).toThrow(/marker/);
    expect(fs.existsSync(path.join(outside, "precious.txt"))).toBe(true);
    expect(fs.existsSync(path.join(unmarked, "f"))).toBe(true);
  });

  it("a tampered dir property cannot make dispose delete outside the root", () => {
    const r = root();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-outside-"));
    fs.writeFileSync(path.join(outside, "precious.txt"), "keep");
    const b = createRunSandbox({ taskId: "a", agentId: "x", root: r });
    const real = b.dir;
    (b as { dir: string }).dir = outside;
    b.dispose(); // works from the closed-over dir, not the mutable property
    expect(fs.existsSync(path.join(outside, "precious.txt"))).toBe(true);
    expect(fs.existsSync(real)).toBe(false);
  });

  it("sweeps only old, marked sandboxes", () => {
    const r = root();
    const a = createRunSandbox({ taskId: "old", agentId: "x", root: r });
    const b = createRunSandbox({ taskId: "new", agentId: "x", root: r });
    const stray = path.join(r, "not-a-sandbox");
    fs.mkdirSync(stray);
    expect(sweepStaleSandboxes(r, 1_000, Date.now() + 60_000)).toBe(2);
    expect(fs.existsSync(a.dir)).toBe(false);
    expect(fs.existsSync(b.dir)).toBe(false);
    expect(fs.existsSync(stray)).toBe(true);
    const keep = createRunSandbox({ taskId: "k", agentId: "x", root: r });
    expect(sweepStaleSandboxes(r)).toBe(0);
    expect(fs.existsSync(keep.dir)).toBe(true);
    keep.dispose();
  });
});

describe("environment overrides", () => {
  it("points OpenCode at a harness-written config and TEMP at the scratch dir, never at HOME", () => {
    const b = createRunSandbox({ taskId: "t", agentId: "opencode", root: root() });
    const env = b.env();
    expect(env.OPENCODE_CONFIG).toBe(b.path("opencode.json"));
    expect(JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG!, "utf8"))).toMatchObject({ share: "disabled", autoupdate: false });
    expect([env.TEMP, env.TMP, env.TMPDIR]).toEqual([b.scratch, b.scratch, b.scratch]);
    for (const k of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CODEX_HOME", "APPDATA"]) expect(env[k]).toBeUndefined();
    b.dispose();
  });

  it("redirects Aider's history files into the sandbox", () => {
    const b = createRunSandbox({ taskId: "t", agentId: "aider", root: root() });
    const env = b.env();
    for (const k of ["AIDER_CHAT_HISTORY_FILE", "AIDER_INPUT_HISTORY_FILE", "AIDER_LLM_HISTORY_FILE"]) expect(env[k]!.startsWith(b.dir + path.sep)).toBe(true);
    b.dispose();
  });
});

describe("session policy", () => {
  it("is data with a safe default for an unknown agent", () => {
    const p = sessionPolicy("some-new-agent");
    expect(p.forbiddenFlags).toEqual(expect.arrayContaining(["--continue", "--resume", "--session-id"]));
    expect(forbiddenIn("some-new-agent", ["--continue", "x"])).toEqual(["--continue"]);
    expect(forbiddenIn("some-new-agent", ["--resume=abc"])).toEqual(["--resume"]);
    expect(forbiddenIn("some-new-agent", ["-p", "continue the work"])).toEqual([]);
  });

  it("forbids the short and subcommand forms only where they mean resume", () => {
    expect(forbiddenIn("claude-code", ["-p", "x", "-c"])).toEqual(["-c"]);
    expect(forbiddenIn("claude-code", ["-r", "id"])).toEqual(["-r"]);
    expect(forbiddenIn("codex", ["exec", "resume", "--last"])).toEqual(expect.arrayContaining(["resume", "--last"]));
    expect(forbiddenIn("codex", ["-c", "model=o3", "exec", "x"])).toEqual([]); // codex -c is a config override
    expect(() => assertFreshSession("opencode", ["run", "--continue", "x"])).toThrow(/new session/);
    expect(() => assertFreshSession("opencode", ["run", "x"])).not.toThrow();
  });

  it("adds an ephemeral flag only when the agent's help lists it", () => {
    expect(ephemeralArgs("claude-code", "  --no-session-persistence   Disable session persistence")).toEqual(["--no-session-persistence"]);
    expect(ephemeralArgs("claude-code", "--print --permission-mode")).toEqual([]);
    expect(ephemeralArgs("codex", "  --ephemeral  Run without persisting")).toEqual(["--ephemeral"]);
    expect(ephemeralArgs("unknown", "--ephemeral")).toEqual([]);
  });

  const HELP = "--mode plan --permission-mode plan --approval-mode plan --sandbox read-only --json-schema --output-schema --output-format --no-session-persistence --ephemeral --dir --auto --yolo --dry-run --no-auto-commits --force --allow-all-tools";

  it("never puts a forbidden flag in any built-in agent's argument list", () => {
    expect(CLI_AGENTS.length).toBeGreaterThan(10);
    for (const def of CLI_AGENTS) {
      for (const access of ["read", "edit", "full"] as const) {
        let own: string[];
        try {
          own = def.args("hello", access, HELP);
        } catch (e) {
          // An agent whose flags cannot be limited to this access level refuses it (agents.ts AccessNotRestrictable, security plan F7).
          expect((e as Error).name).toBe("AccessNotRestrictable");
          continue;
        }
        const args = [...own, ...(def.modelArgs?.("m") ?? []), ...(def.dirArgs?.("/work") ?? []), ...(def.acp?.args ?? []), ...(def.mcpServer ?? [])];
        expect(forbiddenIn(def.id, args), def.id + " " + access).toEqual([]);
      }
      for (const way of waysFromHelp(def, HELP, false)) expect(forbiddenIn(def.id, way.args), def.id + " way " + way.id).toEqual([]);
    }
  });

  it("never puts a forbidden flag in any cataloged agent's documented forms", () => {
    const catalog = loadCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(100);
    for (const a of catalog) {
      for (const form of [a.oneshot, a.acp, a.mcpServer, a.server, a.rpc]) expect(forbiddenIn(a.id, form ?? []), a.id).toEqual([]);
    }
  });
});
