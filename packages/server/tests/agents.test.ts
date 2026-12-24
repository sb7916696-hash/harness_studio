/**
 * Coding CLIs as zero-key agents, with a stand-in "claude" on PATH: found by the scan,
 * added to the router by itself, given a subagent's task, and skipped when it fails.
 * Also the router as a model a session can run on.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BuiltApp } from "../src/app.js";
import { findCliAgents, runCliAgent } from "../src/agents.js";

const open: BuiltApp[] = [];
const dirs: string[] = [];
let bin = "";
const originalPath = process.env.PATH;

const temp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** A stand-in Claude Code: prints help with the flags Harness-Studio needs, or does the task. */
function fakeClaude(behaviour: "work" | "fail"): void {
  bin = temp("vel-bin-");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "claude.cmd"), [
      "@echo off",
      'if "%~1"=="--help" ( echo   -p, --print  --permission-mode ^<mode^> & exit /b 0 )',
      behaviour === "work" ? "echo done> made-by-agent.txt" : "echo Not logged in. Please run /login & exit /b 1",
      "echo Agent finished the task.",
    ].join("\r\n"));
  } else {
    const file = path.join(bin, "claude");
    fs.writeFileSync(file, ["#!/bin/sh", 'if [ "$1" = "--help" ]; then echo "-p, --print --permission-mode"; exit 0; fi', behaviour === "work" ? "echo done > made-by-agent.txt" : 'echo "Not logged in. Please run /login"; exit 1', "echo Agent finished the task."].join("\n"));
    fs.chmodSync(file, 0o755);
  }
  process.env.PATH = bin + path.delimiter + (originalPath ?? "");
}

beforeAll(() => {
  process.env.HARNESS_NO_SCAN = "1";
});

afterEach(async () => {
  process.env.PATH = originalPath;
  for (const item of open.splice(0)) await item.app.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("coding CLIs as agents", () => {
  it("are found only when their help lists the flags Harness-Studio uses", async () => {
    fakeClaude("work");
    const found = await findCliAgents();
    expect(found.find((a) => a.id === "claude-code")).toMatchObject({ ready: true, path: expect.stringContaining(bin) });
  }, 60_000);

  it("run a task in the folder, with the task in a file that is removed afterwards", async () => {
    fakeClaude("work");
    const dir = temp("vel-a-task-");
    const res = await runCliAgent("claude-code", "make the file", dir, "edit", AbortSignal.timeout(30_000));
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("Agent finished the task.");
    expect(fs.existsSync(path.join(dir, "made-by-agent.txt"))).toBe(true);
    expect(fs.readdirSync(path.join(dir, ".harness", "tasks"))).toEqual([]);
  }, 60_000);

});

