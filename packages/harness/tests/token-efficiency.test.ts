/**
 * Token efficiency, each change with a check of what it really does:
 * - MCP tools are offered by name until loaded, then with their REAL schema (it was never sent);
 * - compaction doesn't run when only the system prompt and tools fill the window;
 * - a summary never contains the summary before it.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { CanonicalMessage } from "@harness-studio/shared";
import { checkBudget } from "../src/context/budget.js";
import { compactHistory } from "../src/context/compaction.js";
import { LOAD_TOOLS, offeredTools } from "../src/loop/tool-loader.js";
import { toProviderToolSchemas } from "../src/tools/index.js";
import type { BuiltinTool } from "../src/tools/registry.js";

const builtin: BuiltinTool = { name: "Read", description: "Read a file", isReadOnly: true, parameters: z.object({ file_path: z.string() }), parse: (i) => ({ ok: true, args: i }), execute: async () => ({ text: "", isError: false }) };
// An MCP tool the way the bridge makes it: a loose zod shape, the server's real schema beside it.
const bigSchema = { type: "object", properties: { element: { type: "string", description: "x".repeat(4000) }, target: { type: "string" } }, required: ["target"] };
const mcp = (name: string): BuiltinTool => ({ name, description: "Clicks an element on the page.\nLong details…", isReadOnly: false, parameters: z.record(z.string(), z.unknown()), inputSchema: bigSchema, deferred: true, parse: (i) => ({ ok: true, args: i }), execute: async () => ({ text: "", isError: false }) });

describe("lazy MCP tool loading", () => {
  it("sends MCP tools by name only, until the model loads them", async () => {
    const all = [builtin, mcp("mcp__playwright__browser_click"), mcp("mcp__playwright__browser_type")];
    const loaded = new Set<string>();
    const before = offeredTools(all, loaded);
    expect(before.map((t) => t.name)).toEqual(["Read", LOAD_TOOLS]);
    expect(before[1]!.description).toContain("mcp__playwright__browser_click: Clicks an element on the page.");
    const sizeBefore = JSON.stringify(toProviderToolSchemas(before)).length;
    const sizeEager = JSON.stringify(toProviderToolSchemas(all)).length;
    expect(sizeBefore).toBeLessThan(sizeEager / 4);
    // The model loads one; from then on it gets that tool with the server's real schema.
    const out = await before[1]!.execute({ names: ["mcp__playwright__browser_click"] }, {} as never);
    expect(out.text).toContain("Loaded: mcp__playwright__browser_click");
    const after = offeredTools(all, loaded);
    expect(after.map((t) => t.name)).toEqual(["Read", "mcp__playwright__browser_click", LOAD_TOOLS]);
    const sent = toProviderToolSchemas(after).find((t) => t.name === "mcp__playwright__browser_click")!;
    // The required field the model never saw before (Playwright: "target: missing required property").
    expect((sent.parameters as { required?: string[] }).required).toEqual(["target"]);
  });
});

const msg = (role: "user" | "assistant", text: string, id = role + Math.random()): CanonicalMessage => ({ id, role, blocks: [{ kind: "text", text }] });

describe("compaction", () => {
  it("does not run when only the system prompt and tools fill the window", () => {
    const tiny = [msg("user", "hi"), msg("assistant", "Hello!"), msg("user", "hi")];
    // A small window whose overhead alone is past 80%.
    expect(checkBudget(tiny, 8_000, 0.8, 7_000).needsCompaction).toBe(false);
    // A long conversation still compacts.
    const long = Array.from({ length: 40 }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", "word ".repeat(300)));
    expect(checkBudget(long, 8_000, 0.8, 1_000).needsCompaction).toBe(true);
  });

  it("never folds an earlier summary into the next one", async () => {
    const long = " detail".repeat(1_500); // ~2.6k tokens per message, so compaction really drops some
    const first = await compactHistory({ messages: [msg("user", "build a calculator web app" + long), msg("assistant", "Planned it." + long), msg("user", "go" + long), msg("assistant", "done" + long)], window: 1_000, floorFraction: 0.001 });
    expect(first.droppedMessages.length).toBeGreaterThan(0);
    const history = [first.summaryMessage, ...first.retained, msg("user", "now add dark mode" + long), msg("assistant", "added" + long)];
    const second = await compactHistory({ messages: history, window: 1_000, floorFraction: 0.001 });
    expect(second.droppedMessages.some((m) => m.id.startsWith("compaction-"))).toBe(true);
    const text = (second.summaryMessage.blocks[0] as { text: string }).text;
    expect(text.match(/\[Context compaction summary/g)?.length).toBe(1);
    expect(text).toContain("build a calculator web app");
  });
});
