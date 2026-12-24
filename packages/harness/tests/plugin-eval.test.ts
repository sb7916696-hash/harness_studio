/**
 * `plugin eval` with an injected runner: case discovery, deterministic graders,
 * the two-arm ablation, reports and the load errors for unsupported features.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findCaseDirs,
  findPluginRoot,
  parseEvalArgs,
  runEvalSuite,
  type EvalCommandOptions,
  type EvalRunner,
} from "../src/plugins/eval.js";

let root: string;
let plugin: string;
let home: string;
let out: string;

function write(rel: string, body: string): void {
  const file = path.join(plugin, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, "utf-8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-eval-test-"));
  plugin = path.join(root, "demo-plugin");
  home = path.join(root, "home");
  out = path.join(root, "out");
  fs.mkdirSync(home, { recursive: true });
  write(".claude-plugin/plugin.json", JSON.stringify({ name: "demo", version: "1.0.0" }));

  write(
    "evals/basic/prompt.md",
    ["---", "name: basic", "description: says hello", "tags: [smoke]", "runs: 1", "---", "", "Say hello to the world.", ""].join("\n"),
  );
  write("evals/basic/graders/regex.md", ["---", "type: regex", "pattern: hello world", "---", "", "The answer greets the world.", ""].join("\n"));
  write("evals/basic/graders/read.md", ["---", "type: tool_used", "tool: Read", "---"].join("\n"));
  write("evals/basic/graders/order.md", ["---", "type: tool_order", "before: Read", "after: Write", "---"].join("\n"));
  write("evals/basic/graders/file.md", ["---", "type: file_exists", "path: out/*.txt", "---"].join("\n"));
  write("evals/basic/graders/skill.md", ["---", "type: tool_used", "tool: Skill", "arm: with-only", "---"].join("\n"));

  // A case that must be refused, not silently scored.
  write("evals/refused/prompt.md", ["---", "name: refused", "runs: 1", "---", "Try the baseline.", ""].join("\n"));
  write("evals/refused/graders/baseline.md", ["---", "type: baseline", "baseline_file: expected.txt", "---"].join("\n"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const options = (): EvalCommandOptions => ({
  target: plugin,
  tags: [],
  threshold: 1,
  concurrency: 1,
  allowedTools: [],
  scaffold: false,
  keepTemp: false,
  quiet: true,
  ablation: "with-without",
  outputDir: out,
});

const runner: EvalRunner = async (request) => {
  const withPlugin = request.pluginDir !== null;
  if (withPlugin) {
    fs.mkdirSync(path.join(request.cwd, "out"), { recursive: true });
    fs.writeFileSync(path.join(request.cwd, "out", "result.txt"), "done", "utf-8");
  }
  return {
    finalText: withPlugin ? "hello world" : "hello",
    toolCalls: withPlugin
      ? [{ tool: "Skill", input: { skill: "demo" } }, { tool: "Read", input: { file_path: "a.txt" } }, { tool: "Write", input: { file_path: "out/result.txt" } }]
      : [{ tool: "Read", input: { file_path: "a.txt" } }, { tool: "Write", input: { file_path: "out/result.txt" } }],
    events: [],
    error: null,
    authFailed: false,
    exitCode: 0,
  };
};

describe("plugin eval", () => {
  it("finds the plugin, its cases, and the case directory", () => {
    expect(findPluginRoot(plugin)).toBe(plugin);
    expect(findCaseDirs(path.join(plugin, "evals")).map((d) => path.basename(d))).toEqual(["basic", "refused"]);
  });

  it("scores the with arm, keeps arm-only graders unscored in the baseline, and writes reports", async () => {
    const suite = await runEvalSuite(options(), { runner, home, cwd: plugin });

    expect(suite.loadErrors).toHaveLength(1);
    expect(suite.loadErrors[0]?.case).toBe("refused");
    expect(suite.loadErrors[0]?.error).toContain("baseline graders are not supported");

    expect(suite.cases).toHaveLength(1);
    const basic = suite.cases[0];
    expect(basic?.name).toBe("basic");
    expect(basic?.arms.with).toHaveLength(1);
    expect(basic?.arms.without).toHaveLength(1);
    expect(basic?.aggregates.score).toBe(1);
    expect(basic?.aggregates.delta).toBeCloseTo(0.5, 5);

    const withRun = basic?.arms.with[0];
    const withoutRun = basic?.arms.without?.[0];
    expect(withRun?.graders.find((g) => g.name === "skill")).toMatchObject({ scored: true, passed: true });
    expect(withoutRun?.graders.find((g) => g.name === "skill")).toMatchObject({ scored: false, passed: false });
    expect(withoutRun?.graders.find((g) => g.name === "regex")).toMatchObject({ scored: true, passed: false });
    expect(withRun?.files).toEqual(["out/result.txt"]);

    expect(fs.existsSync(path.join(out, "aggregate-result.json"))).toBe(true);
    expect(fs.existsSync(path.join(out, "report.html"))).toBe(true);
    const report = fs.readFileSync(path.join(out, "report.html"), "utf-8");
    expect(report).toContain("Harness-Studio plugin eval");
    expect(report).toContain("basic");
  });

  it("parses CLI flags and rejects a bad threshold", () => {
    const parsed = parseEvalArgs(["my-plugin", "--runs", "2", "--tag", "a,b", "--ablation", "none", "-j", "3", "--allow-tools", "Read", "Write"]);
    expect(parsed.target).toBe("my-plugin");
    expect(parsed.runs).toBe(2);
    expect(parsed.tags).toEqual(["a", "b"]);
    expect(parsed.ablation).toBe("none");
    expect(parsed.concurrency).toBe(3);
    expect(parsed.allowedTools).toEqual(["Read", "Write"]);
    expect(() => parseEvalArgs(["--threshold", "1.5"])).toThrow(/threshold/);
  });
});
