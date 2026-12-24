/**
 * Security plan F7: "edit" access never maps to a flag that also allows shell commands; approval-skipping flags only at "full" with consent.
 * No process is started: argument lists only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS, runCliAgent, type CliAgentDef } from "../src/agents.js";
import { assertNoDangerousFlag, dangerousFlags, runHeadless } from "../src/router/transports.js";

const HELP = "--approval-mode --yolo --force --allow-all-tools --allow-tool --auto --yes-always --no-auto-commits --no-suggest-shell-commands --dry-run --dangerously-allow-all --mode --permission-mode";

function argsOrRefusal(def: CliAgentDef, access: "read" | "edit" | "full", help = HELP): string[] | "refused" {
  try {
    return def.args("hello", access, help);
  } catch (e) {
    expect((e as Error).name).toBe("AccessNotRestrictable");
    return "refused";
  }
}

describe("F7: access levels and approval-skipping flags", () => {
  it("read and edit never carry a flag from the deny set, for every built-in agent", () => {
    for (const def of CLI_AGENTS) {
      for (const access of ["read", "edit"] as const) {
        const a = argsOrRefusal(def, access);
        if (a === "refused") continue;
        expect(dangerousFlags(a), def.id + " " + access).toEqual([]);
        expect(a.some((x) => x.startsWith("--dangerously-")), def.id + " " + access).toBe(false);
      }
    }
  });

  it("agents that cannot be limited to edit refuse it instead of adding a shell-capable flag", () => {
    const get = (id: string) => CLI_AGENTS.find((d) => d.id === id)!;
    expect(argsOrRefusal(get("cursor-agent"), "edit")).toBe("refused");
    expect(argsOrRefusal(get("opencode"), "edit")).toBe("refused");
    expect(argsOrRefusal(get("copilot-cli"), "edit", "--prompt")).toBe("refused");
    expect(argsOrRefusal(get("aider"), "edit", "--message --yes-always")).toBe("refused");
    expect(argsOrRefusal(get("gemini-cli"), "edit", "--prompt --yolo")).toBe("refused");
  });

  it("where help lists a narrower flag, edit uses it", () => {
    const get = (id: string) => CLI_AGENTS.find((d) => d.id === id)!;
    expect(argsOrRefusal(get("copilot-cli"), "edit")).toEqual(expect.arrayContaining(["--allow-tool", "write"]));
    const aider = argsOrRefusal(get("aider"), "edit") as string[];
    expect(aider).toContain("--no-suggest-shell-commands");
    expect(aider).toContain("--no-auto-commits");
    expect(argsOrRefusal(get("aider"), "read") as string[]).not.toContain("--yes-always");
    expect(argsOrRefusal(get("gemini-cli"), "edit")).toEqual(expect.arrayContaining(["--approval-mode", "auto_edit"]));
    expect(argsOrRefusal(get("droid"), "edit")).toEqual(["exec", "--auto", "low", "hello"]);
  });

  it("full carries the flags (and only full)", () => {
    const get = (id: string) => CLI_AGENTS.find((d) => d.id === id)!;
    expect(argsOrRefusal(get("cursor-agent"), "full")).toContain("--force");
    expect(argsOrRefusal(get("opencode"), "full")).toContain("--auto");
    expect(argsOrRefusal(get("claude-code"), "full")).toContain("bypassPermissions");
  });

  it("assertNoDangerousFlag: refuses deny-set flags below full, and full without consent", () => {
    for (const bad of [["--dangerously-skip-permissions"], ["--yolo"], ["--yes-always"], ["--force"], ["--allow-all-tools"], ["--approval-mode", "yolo"], ["--permission-mode", "bypassPermissions"]]) {
      expect(() => assertNoDangerousFlag(["x", ...bad], "edit"), bad.join(" ")).toThrow();
      expect(() => assertNoDangerousFlag(["x", ...bad], "read"), bad.join(" ")).toThrow();
      expect(() => assertNoDangerousFlag(["x", ...bad], "full", true), bad.join(" ")).not.toThrow();
    }
    expect(() => assertNoDangerousFlag(["x"], "full")).toThrow(/fullConsent/);
    expect(() => assertNoDangerousFlag(["--yes-always", "--no-suggest-shell-commands"], "edit")).not.toThrow();
    expect(() => assertNoDangerousFlag(["--approval-mode", "auto_edit"], "edit")).not.toThrow();
  });

  it("only the flags the approval gate allowed pass below full, and `--flag=value` counts", () => {
    expect(() => assertNoDangerousFlag(["x", "--auto-approve"], "read", false, ["--auto-approve"])).not.toThrow();
    expect(() => assertNoDangerousFlag(["x", "--approval-mode", "yolo"], "read", false, ["--approval-mode", "yolo"])).not.toThrow();
    expect(() => assertNoDangerousFlag(["x", "--auto-approve", "--yolo"], "read", false, ["--auto-approve"])).toThrow(/--yolo/);
    for (const bad of ["--permission-mode=bypassPermissions", "--yolo=true", "--approval-mode=yolo", "--force=1"]) expect(() => assertNoDangerousFlag(["x", bad], "edit"), bad).toThrow();
  });

  it("runHeadless refuses a way whose args skip permissions at edit access (nothing is started)", async () => {
    const id = "test-f7-agent";
    CLI_AGENTS.push({ id, name: "F7 test agent", commands: [process.execPath], helpArgs: ["--help"], requires: [], args: () => [] });
    try {
      const run = runHeadless({ agentId: id, model: null, task: "t", cwd: process.cwd(), access: "edit", signal: new AbortController().signal, way: { args: ["--dangerously-skip-permissions", "{prompt}"], inline: true } });
      await expect(run.next()).rejects.toThrow(/Refusing to run with --dangerously-skip-permissions/);
    } finally {
      CLI_AGENTS.splice(CLI_AGENTS.findIndex((d) => d.id === id), 1);
    }
  });

  it("runHeadless: a directly started program gets the prompt's quotes and shell characters as they are, with the way's reply schema", async () => {
    // agy's way keeps its flags on the command line and only the prompt goes in a file; those flags include a JSON
    // schema with quotes. A direct spawn is not a shell, so the schema must not turn a working way into a refusal.
    const id = "test-direct-agent";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-direct-"));
    CLI_AGENTS.push({ id, name: "Direct test agent", commands: [process.execPath], helpArgs: ["--version"], requires: [], args: () => [] });
    try {
      const task = 'He said "hi" & <left> 100% ! ^ok^ | pipe';
      const schema = '{"answer":"string"}';
      let text = "";
      let code: number | null = -1;
      const run = runHeadless({
        agentId: id, model: null, task, cwd: dir, access: "read", signal: new AbortController().signal,
        way: { args: ["-e", "process.stdout.write(process.argv.slice(1).join('|'))", "{prompt}", "{schemaJson}"], inline: true },
        schema: { file: "", json: schema },
      });
      for await (const c of run) {
        if (c.type === "text") text += c.text;
        if (c.type === "exit") code = c.code;
      }
      expect(code).toBe(0);
      expect(text).toBe(task + "|" + schema);
    } finally {
      CLI_AGENTS.splice(CLI_AGENTS.findIndex((d) => d.id === id), 1);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runHeadless still refuses shell characters when the program is a .cmd shim (cmd would read them)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-shim-"));
    const shim = path.join(dir, "fake-agent.cmd");
    fs.writeFileSync(shim, "@echo off\r\necho hi\r\n");
    const id = "test-shim-agent";
    CLI_AGENTS.push({ id, name: "Shim test agent", commands: [shim], helpArgs: [], requires: [], args: () => [] });
    try {
      const run = runHeadless({ agentId: id, model: null, task: "t", cwd: dir, access: "read", signal: new AbortController().signal, way: { args: ["& echo hi", "{prompt}"], inline: true } });
      await expect(run.next()).rejects.toThrow(/Refusing to pass shell characters/);
    } finally {
      CLI_AGENTS.splice(CLI_AGENTS.findIndex((d) => d.id === id), 1);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runCliAgent: a direct program gets its arguments as they are; a .cmd shim still refuses them", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-runcli-"));
    const raw = '"%&|<>^!"';
    const directId = "test-runcli-direct";
    const shimId = "test-runcli-shim";
    const shim = path.join(dir, "fake-agent.cmd");
    fs.writeFileSync(shim, "@echo off\r\necho hi\r\n");
    CLI_AGENTS.push({ id: directId, name: "runCliAgent direct", commands: [process.execPath], helpArgs: ["--version"], requires: [], args: () => ["-e", "process.stdout.write(process.argv[1])", raw] });
    CLI_AGENTS.push({ id: shimId, name: "runCliAgent shim", commands: [shim], helpArgs: [], requires: [], args: () => ["echo", raw] });
    try {
      const ok = await runCliAgent(directId, "task", dir, "read", new AbortController().signal);
      expect(ok.exitCode).toBe(0);
      expect(ok.output).toBe(raw);
      await expect(runCliAgent(shimId, "task", dir, "read", new AbortController().signal)).rejects.toThrow(/Refusing to pass shell characters/);
    } finally {
      for (const id of [directId, shimId]) CLI_AGENTS.splice(CLI_AGENTS.findIndex((d) => d.id === id), 1);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nothing in the router passes access \"full\" (it is reachable only by an explicit caller)", () => {
    const dir = path.join(__dirname, "..", "src", "router");
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      if (f === "transports.ts") continue;
      expect(fs.readFileSync(path.join(dir, f), "utf8"), f).not.toMatch(/access:\s*"full"/);
    }
  });
});
