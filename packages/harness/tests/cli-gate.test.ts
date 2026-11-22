import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileP = promisify(execFile);

interface Step {
  type: string;
  chunks?: string[];
  name?: string;
  input?: unknown;
}

/** Answers each chat request with the next script, in the OpenAI streaming format. */
async function scriptedChatServer(scripts: Step[][]): Promise<{ url: string; close(): Promise<void> }> {
  let turn = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gate-model" }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      const steps = scripts[Math.min(turn++, scripts.length - 1)] ?? [];
      const toolCalls = steps.filter((s) => s.type === "tool");
      const send = (delta: object, finish: string | null = null): void => {
        res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + "\n\n");
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const step of steps) if (step.type === "text") send({ content: (step.chunks ?? []).join("") });
      toolCalls.forEach((step, index) => {
        send({ tool_calls: [{ index, id: "call_" + turn + "_" + index, type: "function", function: { name: step.name, arguments: JSON.stringify(step.input) } }] });
      });
      send({}, toolCalls.length > 0 ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

let fixDir = "";
let repoDir = "";

beforeEach(async () => {
  // copy the fixture gate repo into a temp dir per test
  const here = path.dirname(fileURLToPath(import.meta.url));
  fixDir = path.join(here, "fixtures", "gate-repo");
  repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-gate-"));
  await fsp.cp(fixDir, repoDir, { recursive: true });
});
afterEach(async () => {
  await fsp.rm(repoDir, { recursive: true, force: true });
});

describe("headless CLI gate (master §3 Phase 3)", () => {
  it("fixes the failing test in the fixture repo autonomously", async () => {
    // baseline: test must FAIL before the agent runs
    await expect(execFileP(process.execPath, ["calc.test.js"], { cwd: repoDir })).rejects.toMatchObject({ code: 1 });

    const here = path.dirname(fileURLToPath(import.meta.url));
    const cli = path.join(here, "..", "dist", "cli.js");
    const { scripts } = JSON.parse(await fsp.readFile(path.join(repoDir, "agent-steps.json"), "utf-8")) as { scripts: Step[][] };
    const server = await scriptedChatServer(scripts);
    // A throwaway home, holding a provider that points at that server.
    const home = path.join(repoDir, ".home");
    await fsp.mkdir(path.join(home, ".harness"), { recursive: true });
    await fsp.writeFile(path.join(home, ".harness", "settings.json"), JSON.stringify({ customProviders: { gate: { baseUrl: server.url } } }));
    // isolated app-data dir so the run provects its own harness.db
    const dataDir = path.join(repoDir, ".harness-data");
    const res = await execFileP(process.execPath, [
      cli, "run", "fix the failing test",
      "--provider", "gate",
      "--model", "gate-model",
      "--cwd", repoDir,
      "--max-turns", "6",
      // Phase 4 permission wiring: headless runs auto-deny unallowed mutating
      // calls, so the gate grants the two tools the script uses by rule
      "--allow", "Bash(node:*)",
      "--allow", "Edit(**)",
      "--json",
    ], { cwd: process.cwd(), timeout: 45_000, env: { ...process.env, HARNESS_DATA_DIR: dataDir, USERPROFILE: home, HOME: home } }).finally(() => server.close());
    const summary = JSON.parse(res.stdout) as {
      status: string;
      stopReason: string;
      toolCalls: Array<{ toolName: string; isError: boolean }>;
      finalText: string;
    };
    expect(summary.status).toBe("success");
    expect(summary.stopReason).toBe("stop");
    expect(summary.toolCalls.map((c) => c.toolName).join(",")).toContain("Edit");
    expect(summary.toolCalls.every((c) => !c.isError)).toBe(true);
    // after the agent: the test Suite must PASS
    const after = await execFileP(process.execPath, ["calc.test.js"], { cwd: repoDir });
    expect(after.stdout).toContain("All tests pass");
    // calc.js really got fixed
    const calc = await fsp.readFile(path.join(repoDir, "calc.js"), "utf-8");
    expect(calc).toContain("return x * y;");
  });
});
