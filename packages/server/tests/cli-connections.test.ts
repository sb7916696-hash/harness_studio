/**
 * Connection defects found by diagnosing the real CLIs (docs/engineering/live/cli-connections.md):
 * ACP flag spelling chosen from the version's own help (recorded `gemini --help`, `qwen --help`), the recorded
 * ACP handshakes of real agents replayed against AcpClient, and the OpenCode "vel-brain" mode (D-1).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chooseAcpArgs, CLI_AGENTS, leanConfig, listsFlag, OPENCODE_BRAIN_AGENT } from "../src/agents.js";
import { AcpClient } from "../src/acp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const help = (n: string) => fs.readFileSync(path.join(here, "fixtures", "help", n), "utf8");
const acpDef = (id: string) => structuredClone(CLI_AGENTS.find((d) => d.id === id)!.acp!);

describe("ACP flag spelling is decided by the version's help", () => {
  it("listsFlag matches whole flags only", () => {
    expect(listsFlag("--experimental-acp  Starts", "--acp")).toBe(false);
    expect(listsFlag("      --acp   Starts", "--acp")).toBe(true);
  });
  it("Gemini CLI help listing both flags uses --acp", () => {
    const acp = acpDef("gemini-cli");
    expect(chooseAcpArgs(acp, help("gemini-acp-flags.txt"))).toBe(true);
    expect(acp.args).toEqual(["--acp"]);
  });
  it("an older help with only --experimental-acp falls back to it", () => {
    const acp = acpDef("gemini-cli");
    expect(chooseAcpArgs(acp, "  --experimental-acp  Starts the agent in ACP mode")).toBe(true);
    expect(acp.args).toEqual(["--experimental-acp"]);
  });
  it("a help with only --acp picks it (Qwen Code's recorded help)", () => {
    const acp = { args: ["--acp"], helpArgs: ["--help"], requires: ["--acp"] };
    expect(chooseAcpArgs(acp, help("qwen-full.txt"))).toBe(true);
    expect(acp.args).toEqual(["--acp"]);
  });
  it("no listed flag means no ACP", () => {
    expect(chooseAcpArgs({ args: ["--acp"], helpArgs: ["--help"], requires: ["--acp"] }, "--prompt only")).toBe(false);
  });
});

const replay = path.join(here, "fixtures", "replay-acp-agent.mjs");
const recorded = (n: string) => path.join(here, "fixtures", "acp", n + ".log");
const client = (log: string, env: Record<string, string> = {}) => {
  const c = new AcpClient({ file: process.execPath, args: [replay], shell: false }, process.cwd(), "read");
  return { c, start: () => c.start({ ...process.env, REPLAY_LOG: log, ...env } as NodeJS.ProcessEnv) };
};

describe("recorded real ACP handshakes", () => {
  it("OpenCode 1.19.5: real initialize reply (session/new reply is cut in the recording, so a model list of the recorded shape stands in)", async () => {
    const sessionNew = JSON.stringify({ sessionId: "ses_x", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "opencode/big-pickle", options: Array.from({ length: 12 }, (_, i) => ({ value: i === 0 ? "opencode/big-pickle" : "opencode/m" + i })) }] });
    const { c, start } = client(recorded("opencode"), { REPLAY_SESSION_NEW: sessionNew });
    await start();
    expect(c.models.length).toBeGreaterThan(10);
    expect(c.currentModelId).toBe("opencode/big-pickle");
    await c.close();
  });
  it("Gemini CLI without credentials: the agent's refusal reaches the caller verbatim", async () => {
    const { c, start } = client(recorded("gemini-cli"));
    await expect(start()).rejects.toThrow(/API key is missing/);
    await c.close().catch(() => undefined);
  });
  it("Auggie without login: the authentication message is kept", async () => {
    const { c, start } = client(recorded("auto-auggie"));
    await expect(start()).rejects.toThrow(/Authentication required/);
    await c.close().catch(() => undefined);
  });
  it("the mode option lists OpenCode's agents and only listed modes are selected", async () => {
    const sessionNew = JSON.stringify({
      sessionId: "s",
      configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "build", options: [{ value: "build" }, { value: "plan" }, { value: OPENCODE_BRAIN_AGENT }] }],
    });
    const { c, start } = client(recorded("opencode"), { REPLAY_SESSION_NEW: sessionNew });
    await start();
    expect(c.modes).toEqual(["build", "plan", OPENCODE_BRAIN_AGENT]);
    expect(await c.setMode(OPENCODE_BRAIN_AGENT)).toBe(true);
    expect(await c.setMode("nonexistent")).toBe(false);
    await c.close();
  });
});

describe("OpenCode brain agent (D-1)", () => {
  it("the lean config defines a vel-brain agent, even when the user has no MCP servers", () => {
    const env = leanConfig("opencode", path.join(here, "no-such-dir"))!;
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { agent: Record<string, { mode: string; permission?: Record<string, string>; prompt: string }> };
    const a = cfg.agent[OPENCODE_BRAIN_AGENT]!;
    expect(a.mode).toBe("primary");
    // `ask` (the ACP client refuses): "deny" made OpenCode 1.19.5 never answer, no list let it edit files itself
    for (const t of ["edit", "bash"]) expect(a.permission?.[t]).toBe("ask");
    expect(a.prompt).toMatch(/never ask the user for approval/);
  });
  it("other agents get no lean config", () => {
    expect(leanConfig("aider", process.cwd())).toBeNull();
  });
});
