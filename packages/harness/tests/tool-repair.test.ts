/** Small mistakes in a model's tool call are put right before anything looks at the call; a right call is never touched. */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { commandsInText } from "../src/loop/text-commands.js";
import { executeToolCalls } from "../src/loop/turn-executor.js";
import { defineTool, type BuiltinTool } from "../src/tools/registry.js";
import { knownToolName, repairArguments, repairInput } from "../src/tools/repair.js";

const NAMES = ["Read", "Write", "Edit", "Bash", "Grep", "Glob", "WebFetch", "mcp__browser__browser_click", "mcp__a__list", "mcp__b__list"];

describe("a tool's name", () => {
  it("is understood in another agent's spelling, when it can only mean one tool", () => {
    for (const [given, meant] of [["Read", "Read"], ["read", "Read"], ["read_file", "Read"], ["functions.Bash", "Bash"], ["run_terminal_cmd", "Bash"], ["str_replace", "Edit"], ["web-fetch", "WebFetch"], ["browser_click", "mcp__browser__browser_click"], ["mcp__browser__browserClick", "mcp__browser__browser_click"]] as const) expect(knownToolName(given, NAMES), given).toBe(meant);
  });
  it("stays unknown when two tools fit, or none does", () => {
    expect(knownToolName("list", NAMES)).toBeNull();
    expect(knownToolName("delete_everything", NAMES)).toBeNull();
    expect(knownToolName("", NAMES)).toBeNull();
  });
});

const read = (seen: unknown[]): BuiltinTool => defineTool({ name: "Read", description: "", isReadOnly: true, parameters: z.object({ file_path: z.string().min(1), limit: z.number().int().optional() }).strict(), execute: async (input) => (seen.push(input), { text: "ok", isError: false }) });
const write = defineTool({ name: "Write", description: "", isReadOnly: false, parameters: z.object({ file_path: z.string(), content: z.string() }), execute: async () => ({ text: "ok", isError: false }) });
const bash = defineTool({ name: "Bash", description: "", isReadOnly: false, parameters: z.object({ command: z.string(), run_in_background: z.boolean().optional() }), execute: async () => ({ text: "ok", isError: false }) });

describe("a tool's arguments", () => {
  it("are fitted to what the tool takes", () => {
    const tool = read([]);
    expect(repairInput(tool, { path: "a.ts", limit: "20" })).toEqual({ file_path: "a.ts", limit: 20 });
    expect(repairInput(tool, { filePath: "a.ts", limit: null })).toEqual({ file_path: "a.ts" });
    expect(repairInput(tool, { arguments: { file_path: "a.ts" } })).toEqual({ file_path: "a.ts" });
    expect(repairInput(tool, '{"file_path":"a.ts"}')).toEqual({ file_path: "a.ts" });
    expect(repairInput(bash, { cmd: "npm test", run_in_background: "true" })).toEqual({ command: "npm test", run_in_background: true });
    expect(repairInput(write, { file_path: "package.json", content: { name: "x" } })).toEqual({ file_path: "package.json", content: '{\n  "name": "x"\n}' });
  });

  it("that are right, or cannot be read one way only, stay exactly as they came", () => {
    const right = { file_path: "a.ts", limit: 3 };
    expect(repairInput(read([]), right)).toBe(right);
    // A list is not a command, and two candidates for one parameter are not chosen between.
    const list = { command: ["rm", "-rf", "x"] };
    expect(repairInput(bash, list)).toBe(list);
    const none = { limit: 3 };
    expect(repairInput(read([]), none)).toBe(none);
  });

  it("of an MCP tool follow the server's schema, also where it gives alternatives", () => {
    const schema = { type: "object", required: ["loc"], properties: { loc: { type: "array", items: { type: "integer" } }, clicks: { anyOf: [{ type: "integer" }, { type: "null" }] }, label: { type: "string" }, options: { type: "object", properties: { deep: { type: "boolean" } } } } };
    expect(repairArguments({ loc: "[10, 20]", clicks: "2", label: 7, options: { deep: "false" } }, schema)).toEqual({ loc: [10, 20], clicks: 2, label: "7", options: { deep: false } });
    expect(repairArguments({ loc: ["10", "20"] }, schema)).toEqual({ loc: [10, 20] });
    expect(repairArguments({ loc: [1, 2], clicks: null }, schema)).toEqual({ loc: [1, 2], clicks: null });
  });
});

describe("a call with a small mistake", () => {
  const run = async (toolName: string, input: unknown, seen: unknown[]) => {
    const checked: unknown[] = [];
    const out = await executeToolCalls([{ kind: "tool_use", toolUseId: "1", toolName, input } as never], {
      tools: [read(seen), bash],
      baseCtx: { workspaceRoot: ".", readFiles: new Map(), signal: new AbortController().signal },
      emit: () => undefined,
      pipeline: { permissions: { check: async (c: { toolName: string; input: unknown }) => (checked.push([c.toolName, c.input]), { allowed: true }) } } as never,
    });
    return { out, checked, text: JSON.stringify(out.results) };
  };

  it("runs, and permissions are asked about the call that runs", async () => {
    const seen: unknown[] = [];
    const { checked } = await run("read_file", { path: "a.ts", limit: "5" }, seen);
    expect(seen).toEqual([{ file_path: "a.ts", limit: 5 }]);
    expect(checked).toEqual([["Read", { file_path: "a.ts", limit: 5 }]]);
  });

  it("that cannot be put right is refused with what the tool takes", async () => {
    const seen: unknown[] = [];
    const { text } = await run("Read", { limit: 5 }, seen);
    expect(seen).toEqual([]);
    expect(text).toContain("file_path: string (required), limit: integer");
  });
});

it("a command written as text is run under the tool's own name, also with its arguments as text", () => {
  const read = commandsInText('I will look.\n<tool_call>{"name":"read_file","parameters":"{\\"file_path\\":\\"a.ts\\"}"}</tool_call>', new Set(NAMES));
  expect(read.calls).toEqual([{ name: "Read", input: { file_path: "a.ts" } }]);
});
