/**
 * Commands that outlast their timeout or the user's patience move to the background,
 * and the shell Bash falls back to on Windows without Git Bash.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { ProcessRegistry } from "../src/loop/cancellation.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { findPowerShell, powerShellAt, resolveShell } from "../src/shell.js";
import { backgroundLimitMs, bashOutputTool, killShellTool, shutdownBackgroundShells, waitForBackgroundShells } from "../src/tools/background-shells.js";
import { bashTool } from "../src/tools/bash.js";
import { readTool } from "../src/tools/read.js";

const modelNamed = (id: string): ModelInfo => ({
  provider: "mock" as ModelInfo["provider"],
  id,
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  supportsVision: false,
  supportsTools: true,
  supportsThinking: false,
  source: "config",
});

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-run-"));
  // Prints once, then again later, so what the agent has seen can be told apart from what's new.
  fs.writeFileSync(path.join(dir, "job.js"), "console.log('early');setTimeout(()=>console.log('late'),1500);setTimeout(()=>{},60000)");
});

afterEach(async () => {
  await shutdownBackgroundShells();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const ctx = (processes?: ProcessRegistry) => ({
  workspaceRoot: dir,
  readFiles: new Map(),
  signal: new AbortController().signal,
  ...(processes !== undefined ? { processes } : {}),
});
const idOf = (text: string) => /bash_\w+/.exec(text)?.[0] as string;
const output = (shell_id: string) => bashOutputTool.execute({ shell_id }, ctx());

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const usesCmd = resolveShell().kind === "cmd";

describe("a command that reaches its timeout", () => {
  it("moves to the background, saying so, and keeps running", async () => {
    const started = Date.now();
    const res = await bashTool.execute({ command: "node job.js", timeout: 800 }, ctx());
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.isError).toBe(false);
    expect(res.text).toContain("Command did not complete within its 1s timeout and was moved to the background as bash_");
    expect(res.text).toContain("Output so far:\nearly");

    // What the result already showed isn't handed over a second time.
    const id = idOf(res.text);
    let later = "";
    await until(async () => {
      later += (await output(id)).text;
      return later.includes("late");
    });
    expect(later).toContain("still running");
    expect(later).not.toContain("early");

    expect((await killShellTool.execute({ shell_id: id }, ctx())).text).toContain("Stopped");
    await until(async () => (await output(id)).text.includes("exited"));
  }, 30_000);

  it("is left out of the run's own cleanup, so it outlives the run", async () => {
    const processes = new ProcessRegistry();
    const res = await bashTool.execute({ command: "node job.js", timeout: 500 }, ctx(processes));
    expect(processes.size).toBe(0);
    await processes.killAll();
    expect((await output(idOf(res.text))).text).toContain("still running");
  }, 30_000);

  it.skipIf(usesCmd)("is stopped instead if it starts with sleep", async () => {
    const res = await bashTool.execute({ command: "sleep 30", timeout: 500 }, ctx());
    expect(res.isError).toBe(true);
    expect(res.text).toContain("timed out after 500 ms");
    expect(res.text).not.toContain("moved to the background");
  }, 30_000);

  it("isn't mistaken for sleep when it only mentions it", async () => {
    const res = await bashTool.execute({ command: "node job.js sleep", timeout: 500 }, ctx());
    expect(res.text).toContain("moved to the background");
  }, 30_000);

  it("says a folder change in it doesn't carry over", async () => {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "job.js"), "setTimeout(()=>{},60000)");
    const joined = usesCmd || resolveShell().kind === "powershell" ? "cd sub; node job.js" : "cd sub && node job.js";
    const res = await bashTool.execute({ command: joined, timeout: 500 }, ctx());
    expect(res.text).toContain("Session cwd remains " + path.resolve(dir) + "; directory changes made by the backgrounded command do not apply to subsequent commands.");
    const plain = await bashTool.execute({ command: "node job.js abcd", timeout: 500 }, ctx());
    expect(plain.text).not.toContain("Session cwd remains");
  }, 30_000);

  it("is stopped when background commands are turned off, which also refuses starting one", async () => {
    vi.stubEnv("THEVEL_DISABLE_BACKGROUND_TASKS", "1");
    try {
      const processes = new ProcessRegistry();
      const running = bashTool.execute({ command: "node job.js", timeout: 800 }, ctx(processes));
      // Nothing is offered, so the key has nothing to move either.
      await new Promise((r) => setTimeout(r, 200));
      expect(processes.moveToBackground()).toBe(0);
      const res = await running;
      expect(res.isError).toBe(true);
      expect(res.text).toContain("timed out after 800 ms");
      const refused = await bashTool.execute({ command: "node job.js", run_in_background: true }, ctx());
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("turned off");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
});

describe("moving a running command by hand", () => {
  it("returns at once and leaves it running, with its output so far", async () => {
    const processes = new ProcessRegistry();
    const running = bashTool.execute({ command: "node job.js" }, ctx(processes));
    await new Promise((r) => setTimeout(r, 400));
    expect(processes.moveToBackground()).toBe(1);
    const res = await running;
    expect(res.isError).toBe(false);
    expect(res.text).toContain("The user moved this command to the background as bash_");
    expect(processes.size).toBe(0);
    await until(async () => (await output(idOf(res.text))).text.includes("late"));
    // It's off the list now, so nothing is left to move.
    expect(processes.moveToBackground()).toBe(0);
  }, 30_000);

  it.skipIf(usesCmd)("works on a command that starts with sleep, as the user asked for it", async () => {
    const processes = new ProcessRegistry();
    const running = bashTool.execute({ command: "sleep 30" }, ctx(processes));
    await new Promise((r) => setTimeout(r, 300));
    processes.moveToBackground();
    expect((await running).text).toContain("moved this command to the background");
  }, 30_000);

  it("does nothing to a command being stopped", async () => {
    const processes = new ProcessRegistry();
    const controller = new AbortController();
    const running = bashTool.execute({ command: "node job.js" }, { ...ctx(processes), signal: controller.signal });
    await new Promise((r) => setTimeout(r, 300));
    controller.abort();
    processes.moveToBackground();
    expect((await running).text).toContain("cancelled by abort signal");
  }, 30_000);
});

describe("a subagent's command", () => {
  it("ends with the subagent's run even after moving, and only the key reaches it from above", async () => {
    const parent = new ProcessRegistry();
    const child = new ProcessRegistry(parent);
    const running = bashTool.execute({ command: "node job.js" }, ctx(child));
    await new Promise((r) => setTimeout(r, 300));

    // Ctrl+Enter must not count it: the parent is still stuck in the subagent, so it can't read anything.
    expect(parent.moveToBackground()).toBe(0);
    expect(parent.moveToBackground(true)).toBe(1);
    const res = await running;
    expect(res.text).toContain("moved this command to the background");

    const id = idOf(res.text);
    expect((await output(id)).text).toContain("still running");
    await child.killAll();
    await until(async () => (await output(id)).text.includes("exited"));
  }, 30_000);
});

describe("a command started while queued messages wait", () => {
  it("moves aside at once, and the flag ends when the agent reads them", async () => {
    const processes = new ProcessRegistry();
    processes.moveNewCommands = true;
    const started = Date.now();
    const res = await bashTool.execute({ command: "node job.js" }, ctx(processes));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.text).toContain("moved this command to the background");

    const scripted = new MockProvider({ scripts: [[{ type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]] });
    const loop = new AgentLoop({ provider: scripted, auth: { getSecret: async () => null }, model: modelNamed("m"), tools: [], systemPrompt: "s", workspaceRoot: dir, mode: "bypass", depth: 0 });
    loop.processes.moveNewCommands = true;
    await loop.run("hello");
    expect(loop.processes.moveNewCommands).toBe(false);
  }, 30_000);
});

describe("a subagent's run_in_background command", () => {
  it("ends with its run, where the main conversation's keeps going", async () => {
    const child = new ProcessRegistry(new ProcessRegistry());
    const res = await bashTool.execute({ command: "node job.js", run_in_background: true }, ctx(child));
    expect(child.size).toBe(1);
    await child.killAll();
    await until(async () => (await output(idOf(res.text))).text.includes("exited"));

    const main = new ProcessRegistry();
    await bashTool.execute({ command: "node job.js", run_in_background: true }, ctx(main));
    expect(main.size).toBe(0);
  }, 30_000);
});

describe("a run nobody is watching", () => {
  it("waits for a background command that ends by itself", async () => {
    fs.writeFileSync(path.join(dir, "short.js"), "setTimeout(()=>{},800)");
    const res = await bashTool.execute({ command: "node short.js", run_in_background: true }, ctx());
    await waitForBackgroundShells(60_000, 50);
    expect((await output(idOf(res.text))).text).toContain("exited");
  }, 30_000);

  it("stops one at the time limit instead of waiting for ever, counted from when it entered the background", async () => {
    const res = await bashTool.execute({ command: "node job.js", run_in_background: true }, ctx());
    const started = Date.now();
    await waitForBackgroundShells(1_000, 50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    await until(async () => (await output(idOf(res.text))).text.includes("exited"));
  }, 30_000);

  it("has ten minutes by default, which a setting replaces", () => {
    expect(backgroundLimitMs({})).toBe(600_000);
    expect(backgroundLimitMs({ THEVEL_BACKGROUND_LIMIT_MS: "5000" })).toBe(5_000);
    expect(backgroundLimitMs({ THEVEL_BACKGROUND_LIMIT_MS: "soon" })).toBe(600_000);
  });
});

describe("changing the model during a run", () => {
  it("applies from the next request of that same run", async () => {
    const first = new MockProvider({ scripts: [[{ type: "tool", name: "Read", input: { file_path: "job.js" } }, { type: "finish", reason: "tool_use" }]] });
    const second = new MockProvider({ scripts: [[{ type: "text", chunks: ["switched"] }, { type: "finish", reason: "stop" }]] });
    const auth = { getSecret: async () => null };
    let steps = 0;
    const loop: AgentLoop = new AgentLoop({
      provider: first,
      auth,
      model: modelNamed("old-model"),
      tools: [readTool],
      systemPrompt: "s",
      workspaceRoot: dir,
      permissions: new PermissionEngine({ workspaceRoot: dir, mode: "bypass", sessionId: "s" }),
      mode: "bypass",
      depth: 0,
      drainQueuedMessages: () => {
        if (steps++ === 1) loop.setModel(second, modelNamed("new-model"), auth);
        return [];
      },
    });
    const res = await loop.run("go");
    expect(res.stopReason).toBe("stop");
    expect(first.requests.map((r) => r.model)).toEqual(["old-model"]);
    expect(second.requests.map((r) => r.model)).toEqual(["new-model"]);
  }, 30_000);
});

describe("finding PowerShell", () => {
  const none = () => null;

  it("prefers PowerShell 7, on PATH or where it installs", () => {
    expect(findPowerShell({}, () => false, (p) => (p === "pwsh.exe" ? "D:\\ps\\pwsh.exe" : "C:\\w\\powershell.exe"))).toBe("D:\\ps\\pwsh.exe");
    expect(findPowerShell({ ProgramFiles: "C:\\PF" }, (p) => p === "C:\\PF\\PowerShell\\7\\pwsh.exe", none)).toBe("C:\\PF\\PowerShell\\7\\pwsh.exe");
  });

  it("falls back to the one that comes with Windows, and to nothing", () => {
    const bundled = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    expect(findPowerShell({ SystemRoot: "C:\\Windows" }, (p) => p === bundled, none)).toBe(bundled);
    expect(findPowerShell({}, () => false, (p) => (p === "powershell.exe" ? "E:\\powershell.exe" : null))).toBe("E:\\powershell.exe");
    expect(findPowerShell({}, () => false, none)).toBeNull();
  });

  it("starts it for this process only, and tells the model what it has", () => {
    const shell = powerShellAt("C:\\ps.exe");
    expect(shell.kind).toBe("powershell");
    expect(shell.label).toBe("PowerShell");
    expect(shell.verbatim).toBe(false);
    expect(shell.guidance).toContain("Get-ChildItem");
    const args = shell.args("Get-Date");
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
    expect(args[5]).toContain("\nGet-Date\n");
  });
});

describe.runIf(process.platform === "win32")("without Git Bash on Windows", () => {
  // A real run: nothing here can find Git Bash, so detection has to land on PowerShell by itself.
  async function withoutGitBash() {
    for (const name of ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]) vi.stubEnv(name, dir);
    vi.stubEnv("THEVEL_GIT_BASH_PATH", "");
    vi.stubEnv("PATH", path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"));
    vi.resetModules();
    const shell = await import("../src/shell.js");
    const bash = await import("../src/tools/bash.js");
    const background = await import("../src/tools/background-shells.js");
    return { shell: shell.resolveShell(), bash: bash.bashTool, background };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses PowerShell and tells the model, with real commands, quoting and exit codes", async () => {
    const { shell, bash } = await withoutGitBash();
    expect(shell.kind).toBe("powershell");
    expect(bash.description).toContain(shell.guidance);

    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    const run = (command: string) => bash.execute({ command }, ctx());
    expect((await run("Write-Output (2+3)")).text).toBe("5");
    expect((await run("Get-ChildItem -Name a.txt")).text).toBe("a.txt");
    expect((await run("Get-Content a.txt | Select-Object -Last 1")).text).toBe("two");
    expect((await run('cmd /c "echo hello there"')).text).toBe("hello there");
    expect((await run("Write-Output 'தமிழ் 日本語'")).text).toBe("தமிழ் 日本語");
    expect((await run("Write-Output one\nWrite-Output two")).text).toBe("one\ntwo".replace("\n", "\r\n"));

    const failed = await run("cmd /c exit 4");
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("exit code: 4");
    expect((await run("exit 3")).text).toContain("exit code: 3");
    const missing = await run("Get-Item no-such-file");
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("exit code: 1");
    // A failure that was dealt with doesn't fail the whole line.
    expect((await run("cmd /c exit 4; Write-Output done")).isError).toBe(false);
  }, 60_000);

  it("moves a command at its timeout, stops one that only waits, and stops on request", async () => {
    const { bash, background } = await withoutGitBash();
    const moved = await bash.execute({ command: "ping -n 60 127.0.0.1", timeout: 1_500 }, ctx());
    expect(moved.text).toContain("moved to the background");
    expect(moved.isError).toBe(false);

    const waited = await bash.execute({ command: "Start-Sleep 30", timeout: 1_500 }, ctx());
    expect(waited.isError).toBe(true);
    expect(waited.text).toContain("timed out after 1500 ms");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_500);
    const started = Date.now();
    const stopped = await bash.execute({ command: "ping -n 60 127.0.0.1" }, { ...ctx(), signal: controller.signal });
    expect(stopped.text).toContain("cancelled by abort signal");
    expect(Date.now() - started).toBeLessThan(30_000);

    await background.shutdownBackgroundShells();
  }, 60_000);
});
