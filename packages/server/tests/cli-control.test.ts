/** The generic CLI control (router/cli-control.ts), checked against the REAL --help texts of the installed agents (tests/fixtures/help). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS } from "../src/agents.js";
import { argSafeTitle, CliControl, detectEffortOption, detectNameOption, type CliModelInfo } from "../src/router/cli-control.js";
import { cliTextStream } from "../src/router/cli-text.js";
import { forbiddenIn } from "../src/router/run-sandbox.js";
import type { Runner } from "../src/router/transports.js";

const HELP = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "help");
const help = (agent: string) => fs.readFileSync(path.join(HELP, agent + ".txt"), "utf8");
const AGENT_OF: Record<string, string> = { agy: "antigravity-cli", claude: "claude-code", codex: "codex", gemini: "gemini-cli", qwen: "qwen-code", opencode: "opencode", goose: "goose", copilot: "copilot-cli", aider: "aider" };

describe("detection on the real help texts", () => {
  const NAME: Array<[string, string | null]> = [
    ["claude", "--name"], ["copilot", "--name"], ["goose", "--name"], ["opencode", "--title"],
    ["agy", null], ["aider", null], ["cline", null], ["codex", null], ["gemini", null], ["hermes", null], ["qwen", null],
  ];
  it.each(NAME)("the session name option of %s is %s", (agent, flag) => {
    expect(detectNameOption(help(agent))?.long ?? null).toBe(flag);
  });

  const EFFORT: Array<[string, { kind: string; flag: string; levels: string[] } | null]> = [
    ["agy", { kind: "flag", flag: "--effort", levels: ["low", "medium", "high", "xhigh", "max"] }],
    ["claude", { kind: "flag", flag: "--effort", levels: ["low", "medium", "high", "xhigh", "max"] }],
    ["copilot", { kind: "flag", flag: "--reasoning-effort", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] }],
    ["cline", { kind: "flag", flag: "--thinking", levels: ["none", "low", "medium", "high", "xhigh"] }],
    ["hermes", { kind: "flag", flag: "--reasoning", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] }],
    ["opencode", { kind: "flag", flag: "--variant", levels: ["high", "max", "minimal"] }],
    ["aider", { kind: "flag", flag: "--reasoning-effort", levels: [] }],
    ["codex", { kind: "config", flag: "-c", levels: [] }],
    ["gemini", null], ["qwen", null], ["goose", null],
  ];
  it.each(EFFORT)("the effort option of %s", (agent, want) => {
    const got = detectEffortOption(help(agent));
    if (want === null) expect(got).toBeNull();
    else expect(got).toMatchObject(want);
  });

  it("does not take opencode's boolean --thinking (show thinking blocks) for an effort option", () => {
    expect(detectEffortOption("      --thinking     show thinking blocks     [boolean]\n")).toBeNull();
  });

  it("never takes an option about resuming for a name option", () => {
    expect(detectNameOption("  --name <id>   Resume a session by name\n")).toBeNull();
    expect(detectNameOption("  --name <id>   Set a name for the new session\n")?.long).toBe("--name");
  });
});

function control(agent: string, over: { models?: CliModelInfo[]; acts?: boolean; mayAct?: boolean; profileEfforts?: string[] } = {}): CliControl {
  const def = CLI_AGENTS.find((d) => d.id === AGENT_OF[agent])!;
  return new CliControl({
    def,
    help: async () => help(agent),
    models: async () => over.models ?? [{ id: "m-fast", label: "Fast" }, { id: "m-pro", label: "Pro" }, { id: "m-locked", label: "Locked", usable: false, lockedReason: "needs an upgrade" }],
    profileEfforts: async () => over.profileEfforts ?? [],
    way: () => ({ acts: over.acts === true, inline: true, structured: false }),
    mayActDirectly: () => over.mayAct === true,
  });
}

describe("CliControl", () => {
  it("names the new session with the app's own option, only when its help lists one", async () => {
    const claude = await control("claude").newSession({ title: "Fix: login bug in auth.ts" });
    expect(claude).toMatchObject({ titledByApp: true, fresh: true, launchArgs: ["--name", "Fix: login bug in auth.ts"] });
    expect((await control("opencode").newSession({ title: "Tests: parser" })).launchArgs).toEqual(["--title", "Tests: parser"]);
    expect((await control("goose").newSession({ title: "Docs: readme" })).launchArgs).toEqual(["--name", "Docs: readme"]);
    const agy = await control("agy").newSession({ title: "Fix: x" });
    expect(agy.titledByApp).toBe(false);
    expect(agy.launchArgs).toBeUndefined();
    expect(claude.sessionId).not.toBe((await control("claude").newSession({ title: "x" })).sessionId);
  });

  it("strips characters that would be read as shell syntax from a title on the command line", () => {
    expect(argSafeTitle('Fix: a "b" & c | d %PATH% ^ `x` $y')).not.toMatch(/["%&|^`$]/);
    expect(argSafeTitle("a\nb")).toBe("a b");
  });

  it("lists models with what is usable, the locked reason and the efforts each accepts", async () => {
    const list = (await control("claude").listModels())!;
    expect(list.map((m) => [m.id, m.usable])).toEqual([["m-fast", true], ["m-pro", true], ["m-locked", false]]);
    expect(list[2]!.lockedReason).toBe("needs an upgrade");
    expect(list[0]!.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    // codex: the help lists no levels, its cache does
    expect((await control("codex", { profileEfforts: ["minimal", "low", "medium", "high"] }).listModels())![0]!.effortLevels).toEqual(["minimal", "low", "medium", "high"]);
    expect(await control("claude", { models: [] }).listModels()).toBeNull();
  });

  it("selects the model with the agent's model flag and the effort with the flag its help lists, and says what it applied", async () => {
    expect(await control("claude").select({ model: "m-pro", effort: "high" })).toMatchObject({ ok: true, selected: "m-pro", effort: "high", launchArgs: ["--model", "m-pro", "--effort", "high"] });
    expect(await control("codex", { profileEfforts: ["low", "medium", "high"] }).select({ model: "m-pro", effort: "high" })).toMatchObject({ ok: true, launchArgs: ["-m", "m-pro", "-c", "model_reasoning_effort=high"] });
  });

  it("falls back to the app's own model, with a note, for a locked, unknown or unsupported choice; never a silent wrong model", async () => {
    expect(await control("claude").select({ model: "m-locked" })).toMatchObject({ ok: false, selected: null });
    expect((await control("claude").select({ model: "m-locked" })).note).toMatch(/not usable \(needs an upgrade\)/);
    expect((await control("claude").select({ model: "nope" })).note).toMatch(/does not list model nope/);
    const noEffort = await control("gemini").select({ model: "m-pro", effort: "high" });
    expect(noEffort).toMatchObject({ ok: false, effort: null });
    expect(noEffort.note).toMatch(/lists no effort option/);
    const odd = await control("claude").select({ effort: "ludicrous" });
    expect(odd.ok).toBe(false);
    expect(odd.launchArgs).toBeUndefined();
  });

  it("says files and terminal are the app's own only in acting mode with direct access allowed; otherwise text-command mode", async () => {
    expect(await control("claude").capabilities()).toMatchObject({ files: false, terminal: false, persistentChat: false, source: "help" });
    expect(await control("claude", { acts: true, mayAct: false }).capabilities()).toMatchObject({ files: false, terminal: false });
    expect(await control("claude", { acts: true, mayAct: true }).capabilities()).toMatchObject({ files: true, terminal: true });
  });
});

describe("resume flags stay forbidden", () => {
  it("rejects resume and continue flags for the agents in the policy, and lets the name, model and effort flags through", () => {
    expect(forbiddenIn("claude-code", ["-c"])).toEqual(["-c"]);
    expect(forbiddenIn("claude-code", ["--resume", "abc"])).toEqual(["--resume"]);
    expect(forbiddenIn("codex", ["exec", "resume"])).toEqual(["resume"]);
    expect(forbiddenIn("goose", ["--session-id", "x"])).toEqual(["--session-id"]);
    expect(forbiddenIn("claude-code", ["--name", "Fix: x", "--model", "m", "--effort", "high"])).toEqual([]);
  });

  it("cliTextStream refuses a run whose launch arguments would resume a session, and never starts the app", async () => {
    let started = 0;
    const run: Runner = async function* () {
      started++;
      yield { type: "exit", code: 0, stderr: "" };
    };
    const events: Array<{ type: string; error?: { detail: string } }> = [];
    for await (const e of cliTextStream("claude-code", null, { model: "x", system: "", tools: [], messages: [] }, process.cwd(), new AbortController().signal, run, undefined, { extraArgs: ["--name", "t", "--resume", "abc"] })) events.push(e as never);
    expect(started).toBe(0);
    expect(events[0]).toMatchObject({ type: "error" });
    expect(events[0]!.error!.detail).toMatch(/--resume/);
  });
});
