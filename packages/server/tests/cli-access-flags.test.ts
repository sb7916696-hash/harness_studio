/**
 * Security plan F7: "edit" access never maps to a flag that also allows shell commands; approval-skipping flags only at "full" with consent.
 * No process is started: argument lists only.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS, type CliAgentDef } from "../src/agents.js";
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

  it("nothing in the router passes access \"full\" (it is reachable only by an explicit caller)", () => {
    const dir = path.join(__dirname, "..", "src", "router");
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      if (f === "transports.ts") continue;
      expect(fs.readFileSync(path.join(dir, f), "utf8"), f).not.toMatch(/access:\s*"full"/);
    }
  });
});
