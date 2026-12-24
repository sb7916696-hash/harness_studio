/**
 * Harness-Studio connects CLI agents by itself: from an agent's own --help it finds the ways to use it as
 * a model, tries them, and keeps the first that answers with a correct command. Stand-in agents.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS, defFromHelp, unwrapShim, type CliAgentDef } from "../src/agents.js";
import { Connections, waysFromHelp } from "../src/router/connect.js";
import type { Runner } from "../src/router/transports.js";

// Help texts in the shapes these programs print (flags only; no agent is run).
const PLAN_JSON_HELP = `Usage of tool:
  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)
  --output-format                 Output format for print mode (text, json, stream-json) (default text)
  --json-schema                   Optional JSON schema string or path to a schema file
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively`;
const EXEC_HELP = `Run Codex non-interactively
Usage: tool exec [OPTIONS] [PROMPT]
  -s, --sandbox <SANDBOX_MODE>  [possible values: read-only, workspace-write, danger-full-access]
      --skip-git-repo-check
      --output-schema <FILE>    Path to a JSON Schema file describing the model's final response shape`;
const BARE_HELP = `usage: tool [options]
  --print <prompt>   run one prompt and print the answer`;

const auto = (help: string): CliAgentDef => defFromHelp("tool", help)!;

describe("ways from an agent's own help", () => {
  it("plan mode and a JSON shape when the help offers both, inline first", () => {
    const ways = waysFromHelp(auto(PLAN_JSON_HELP), PLAN_JSON_HELP, false);
    expect(ways.map((w) => w.id)).toEqual([
      "--mode plan · JSON shape · prompt inline",
      "--mode plan · JSON shape (file) · prompt inline",
      "--mode plan · <tool_call> text · prompt inline",
      "--mode plan · JSON shape (file) · prompt in a file",
      "--mode plan · <tool_call> text · prompt in a file",
    ]);
    expect(ways[0]!.args).toEqual(["--print", "{prompt}", "--mode", "plan", "--output-format", "json", "--json-schema", "{schemaJson}"]);
    expect(ways[1]!.args.at(-1)).toBe("{schema}");
  });

  it("a read-only sandbox and an output schema file", () => {
    const def = CLI_AGENTS.find((d) => d.id === "codex")!;
    const ways = waysFromHelp(def, EXEC_HELP, false);
    expect(ways[0]!.id).toBe("--sandbox read-only · JSON shape (file) · prompt inline");
    expect(ways[0]!.args).toContain("--output-schema");
  });

  it("an npm .cmd wrapper is run as the script it wraps, with no shell", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-shim-"));
    fs.mkdirSync(path.join(dir, "node_modules", "tool", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "tool", "bin", "tool.js"), "");
    // The wrapper npm writes (the last line of it).
    fs.writeFileSync(path.join(dir, "tool.cmd"), '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\bin\\tool.js" %*\r\n');
    expect(unwrapShim(path.join(dir, "tool.cmd"))).toEqual({ command: process.execPath, prefix: [path.join(dir, "node_modules", "tool", "bin", "tool.js")] });
    // Cline's shim starts a script with no extension (node_modules\cline\bin\cline); node runs it.
    fs.mkdirSync(path.join(dir, "node_modules", "cline", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "cline", "bin", "cline"), "#!/usr/bin/env node\n");
    fs.writeFileSync(path.join(dir, "cline.cmd"), '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\cline\\bin\\cline" %*\r\n');
    expect(unwrapShim(path.join(dir, "cline.cmd"))).toEqual({ command: process.execPath, prefix: [path.join(dir, "node_modules", "cline", "bin", "cline")] });
    expect(unwrapShim(path.join(dir, "missing.cmd"))).toBeNull();
    expect(unwrapShim("C:/x/tool.exe")).toBeNull();
  });

  it("no read-only mode is said so; through a shell the prompt goes in a file", () => {
    const ways = waysFromHelp(auto(BARE_HELP), BARE_HELP, true);
    expect(ways.map((w) => w.id)).toEqual(["no read-only mode · <tool_call> text · prompt in a file"]);
  });
});

/** A stand-in agent: answers each way the test says it does. */
function agentThat(answer: (args: string[], cwd: string) => string, seen: string[][] = []): Runner {
  return async function* ({ way, cwd }) {
    const args = way?.args ?? [];
    seen.push(args);
    yield { type: "text", text: answer(args, cwd) };
    yield { type: "exit", code: 0, stderr: "" };
  };
}

function connections(run: Runner, help = PLAN_JSON_HELP): Connections {
  return new Connections(null, { run, help: async () => help, locate: async () => "C:/fake/tool.exe" });
}

const agent = { id: "", name: "Tool", ready: true, version: "1.0" };
function register(help: string): string {
  const def = auto(help);
  if (!CLI_AGENTS.some((d) => d.id === def.id)) CLI_AGENTS.push(def);
  return def.id;
}

describe("Harness-Studio connecting an agent by itself", () => {
  it("keeps the first way that answers with a correct command", async () => {
    const id = register(PLAN_JSON_HELP);
    const seen: string[][] = [];
    // The JSON shape isn't honoured here; plain <tool_call> text is.
    const run = agentThat((args) => (args.includes("--json-schema") ? "" : '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>'), seen);
    const c = await connections(run).connect({ ...agent, id });
    expect(c.state).toBe("connected");
    expect(c.way?.id).toBe("--mode plan · <tool_call> text · prompt inline");
    // Both JSON forms (schema as text, schema in a file) first, then plain text.
    expect(c.tried.map((t) => t.ok)).toEqual([false, false, true]);
    expect(seen.length).toBe(3);
  });

  it("stops after two tries that cannot reach the provider, and says it is the network, not the app", async () => {
    const id = register(PLAN_JSON_HELP);
    const seen: string[][] = [];
    const run: Runner = async function* ({ way }) {
      seen.push(way?.args ?? []);
      yield { type: "exit", code: 1, stderr: "Error: getaddrinfo ENOTFOUND provider.invalid" };
    };
    const c = await connections(run).connect({ ...agent, id });
    expect(c.state).toBe("busy");
    expect(c.note).toContain("could not be reached");
    expect(seen.length).toBe(2);
  });

  it("reads a forced JSON reply", async () => {
    const id = register(PLAN_JSON_HELP);
    const run = agentThat(() => JSON.stringify({ status: "SUCCESS", response: "", structured_output: { text: "", tool_calls: [{ name: "Write", arguments: { file_path: "probe.txt", content: "ok" } }] } }));
    const c = await connections(run).connect({ ...agent, id });
    expect(c.way?.structured).toBe(true);
  });

  it("lets a capable agent act itself, and records that it does", async () => {
    const id = register(BARE_HELP);
    const run = agentThat((_args, cwd) => {
      fs.writeFileSync(path.join(cwd, "probe.txt"), "ok");
      return '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
    });
    const c = await connections(run, BARE_HELP).connect({ ...agent, id });
    expect(c.state).toBe("connected");
    expect(c.way?.actsItself).toBe(true);
    expect(c.note).toMatch(/edited files itself/);
  });

  it("stops at a sign-in problem and says what to do", async () => {
    const id = register(PLAN_JSON_HELP);
    const seen: string[][] = [];
    const run: Runner = async function* ({ way }) {
      seen.push(way?.args ?? []);
      yield { type: "exit", code: 1, stderr: "Error: not logged in. Run login first." };
    };
    const c = await connections(run).connect({ ...agent, id });
    expect(c.state).toBe("not signed in");
    expect(c.note).toMatch(/not signed in/);
    expect(seen.length).toBe(1);
  });

  it("keeps a found way until the agent's version changes", async () => {
    const id = register(PLAN_JSON_HELP);
    let runs = 0;
    const run = agentThat(() => {
      runs++;
      return '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
    });
    const conns = connections(run);
    await conns.connect({ ...agent, id });
    await conns.connect({ ...agent, id });
    expect(runs).toBe(1);
    await conns.connect({ ...agent, id, version: "1.1" });
    expect(runs).toBe(2);
    expect(conns.wayFor(id)).not.toBeNull();
  });

  it("a connection proved in the last hours is kept across a restart, with no new prompt", async () => {
    const id = register(PLAN_JSON_HELP);
    let runs = 0;
    const run = agentThat(() => {
      runs++;
      return '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
    });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "conns-")), "connections.json");
    const hooks = { run, help: async () => PLAN_JSON_HELP, locate: async () => "C:/fake/tool.exe" };
    await new Connections(file, hooks).connect({ ...agent, id });
    expect(runs).toBe(1);
    // Restarted an hour later: still connected, nothing sent.
    const restarted = new Connections(file, { ...hooks, now: () => Date.now() + 60 * 60_000 });
    expect((await restarted.connect({ ...agent, id })).state).toBe("connected");
    expect(runs).toBe(1);
    // Restarted the next day: proved again.
    await new Connections(file, { ...hooks, now: () => Date.now() + 24 * 60 * 60_000 }).connect({ ...agent, id });
    expect(runs).toBe(2);
  });

  it("an agent nothing worked for is tried again only when a new way is possible", async () => {
    const id = register(BARE_HELP);
    let runs = 0;
    const run = agentThat(() => {
      runs++;
      return "I can't help with that.";
    });
    let help = BARE_HELP;
    const conns = new Connections(null, { run, help: async () => help, locate: async () => "C:/fake/tool.exe" });
    const first = await conns.connect({ ...agent, id });
    expect(first.state + " " + first.note + JSON.stringify(first.tried)).toMatch(/^no way found/);
    const afterFirst = runs;
    await conns.connect({ ...agent, id });
    expect(runs).toBe(afterFirst);
    // The same version now shows a plan mode in its help: that way is new, so it is tried.
    help = BARE_HELP + "\n  --mode <mode>   execution mode (auto, plan)";
    await conns.connect({ ...agent, id });
    expect(runs).toBeGreaterThan(afterFirst);
  });

  it("an agent with no one-shot mode gets only the hidden-terminal way", async () => {
    const c = await connections(agentThat(() => "x")).connect({ id: "freebuff", name: "Freebuff", ready: false, version: "0.2" });
    // Its only way in is a hidden terminal (here the stand-in program doesn't exist, so it fails).
    expect(c.tried.map((t) => t.transport)).toEqual(["PTY"]);
    expect(c.state).toBe("no way found");
  });

  it("an agent whose own ways all fail is never sent on to a hidden terminal", async () => {
    // A hidden terminal shows an unconfigured or signed-out agent its first-run menu, and a key pressed there opens a web page.
    const id = register(PLAN_JSON_HELP);
    const c = await connections(agentThat(() => "401 Unauthorized: please log in")).connect({ ...agent, id, version: "9.9" });
    expect(c.tried.length).toBeGreaterThan(0);
    expect(c.tried.map((t) => t.transport)).not.toContain("PTY");
    expect(c.state).not.toBe("connected");
  });

  it("an unknown program is never driven", async () => {
    const c = await connections(agentThat(() => "x")).connect({ id: "no-such-agent", name: "Nothing", ready: false, version: "1" });
    expect(c.state).toBe("interactive only");
    expect(c.tried).toEqual([]);
  });
});
