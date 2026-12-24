import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { leanArgs } from "../src/agents.js";
import { classifyUnavailable } from "../src/router/availability.js";
import { CliReads, isFailure } from "../src/cli-reads.js";
import { versionLine } from "../src/model-pool.js";

describe("what a program says about itself is read once", () => {
  let dir: string, program: string, store: string, runs: number, now: number;
  const answer = (text: string) => async () => (runs++, text);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-reads-"));
    program = path.join(dir, "tool.exe");
    store = path.join(dir, "reads.json");
    fs.writeFileSync(program, "v1");
    runs = 0;
    now = 1_000;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => new CliReads(store, () => now);

  it("is kept across starts, and read again once the program's file changed", async () => {
    expect(await open().read(program, ["--version"], answer("1.2.3"))).toBe("1.2.3");
    expect(await open().read(program, ["--version"], answer("other"))).toBe("1.2.3");
    expect(runs).toBe(1);
    fs.writeFileSync(program, "version two");
    expect(await open().read(program, ["--version"], answer("2.0.0"))).toBe("2.0.0");
    // What the old version said is gone.
    expect(Object.keys(JSON.parse(fs.readFileSync(store, "utf8")) as object)).toHaveLength(1);
  });

  it("is read again when a model list is too old, and only once when asked twice at the same time", async () => {
    const reads = open();
    const [a, b] = await Promise.all([reads.read(program, ["models"], answer("a\nb"), 100), reads.read(program, ["models"], answer("a\nb"), 100)]);
    expect([a, b, runs]).toEqual(["a\nb", "a\nb", 1]);
    now += 200;
    expect(await reads.read(program, ["models"], answer("c"), 100)).toBe("c");
  });

  it("does not keep an error or an empty answer", async () => {
    const reads = open();
    expect(await reads.read(program, ["models"], answer("Error: no such column: project_id"))).toContain("Error");
    expect(await reads.read(program, ["models"], answer(""))).toBe("");
    expect(await reads.read(program, ["models"], answer("model-a"))).toBe("model-a");
    expect(runs).toBe(3);
    expect(isFailure("Usage: tool [options]\n" + "--fail-fast  stop at the first error\n".repeat(20))).toBe(false);
  });

  it("notices an npm package's update behind an unchanged wrapper", async () => {
    const pkg = path.join(dir, "node_modules", "tool");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "cli.js"), "");
    fs.writeFileSync(path.join(pkg, "package.json"), '{"version":"1.0.0"}');
    const cmd = path.join(dir, "tool.cmd");
    fs.writeFileSync(cmd, '@"%~dp0\\node.exe" "%~dp0\\node_modules\\tool\\cli.js" %*');
    const reads = open();
    await reads.read(cmd, ["--version"], answer("1.0.0"));
    fs.writeFileSync(path.join(pkg, "package.json"), '{"version":"1.10.0"}');
    expect(await reads.read(cmd, ["--version"], answer("1.10.0"))).toBe("1.10.0");
  });
});

describe("versionLine", () => {
  it("takes the line with the version, not a hint under it", () => {
    expect(versionLine("GitHub Copilot CLI 0.0.412.\nRun 'copilot update' to check for updates.")).toBe("GitHub Copilot CLI 0.0.412.");
    expect(versionLine("a warning about node 18.2\naider 0.86.2")).toBe("aider 0.86.2");
    expect(versionLine("")).toBe("?");
  });
});

describe("a run starts none of the user's own MCP servers", () => {
  it("switches off Codex's plugins and the servers its settings file defines, and nothing for another agent", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codex-lean-")), "config.toml");
    fs.writeFileSync(file, 'model = "x"\n[mcp_servers.blender]\ncommand = "uvx"\n[mcp_servers.blender.env]\nA = "1"\n[mcp_servers.browse]\ncommand = "browse"\n');
    const help = "  -c, --config <key=value>\n      --disable <FEATURE>\n";
    expect(leanArgs("codex", help, file)).toEqual(["--disable", "plugins", "-c", "mcp_servers.blender.enabled=false", "-c", "mcp_servers.browse.enabled=false"]);
    expect(leanArgs("codex", help, file + ".missing")).toEqual(["--disable", "plugins"]);
    expect(leanArgs("codex", "an older version's help", file)).toEqual([]);
    expect(leanArgs("aider", help, file)).toEqual([]);
  });
  it("a sign-in command that gives no token means: not signed in", () => {
    expect(classifyUnavailable({ detail: "ERROR: provider auth command `powershell` produced an empty token" })?.state).toBe("AUTH");
  });
});
