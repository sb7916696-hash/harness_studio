/** What a task did must survive compaction after compaction, and reach the next model when the model changes. */
import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { compactHistory } from "../src/context/compaction.js";
import { buildHandoff, renderHandoff } from "../src/context/handoff.js";

let n = 0;
const user = (text: string): CanonicalMessage => ({ id: "user-" + ++n, role: "user", blocks: [{ kind: "text", text }] });
const says = (text: string): CanonicalMessage => ({ id: "a-" + ++n, role: "assistant", blocks: [{ kind: "text", text }] });
const did = (toolName: string, input: unknown, result = "ok", isError = false): CanonicalMessage[] => {
  const toolUseId = "t" + ++n;
  return [
    { id: "a-" + n, role: "assistant", blocks: [{ kind: "tool_use", toolUseId, toolName, input }] },
    { id: "r-" + n, role: "user", blocks: [{ kind: "tool_result", toolUseId, content: [{ kind: "text", text: result }], isError }] },
  ];
};
const small = { window: 1_000, floorFraction: 0.001 };
const text = (m: CanonicalMessage) => m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");

describe("the record of a task", () => {
  it("keeps the beginning of the task through three compactions, and the last outcome of a test", async () => {
    let history: CanonicalMessage[] = [user("Build a shop with a cart"), ...did("Write", { file_path: "src/cart.ts", content: "x" }), ...did("Bash", { command: "npm test" }, "2 failed", true), says("next")];
    history = await compact(history);
    history = await compact([...history, user("Use Stripe test mode"), ...did("Edit", { file_path: "src/pay.ts" }), ...did("Bash", { command: "npm test" }, "all passed"), says("next")]);
    history = await compact([...history, ...did("Write", { file_path: "README.md", content: "x" }), ...did("Read", { file_path: "nope" }, "File not found", true), says("next")]);
    const s = text(history[0]!);
    for (const kept of ["Build a shop with a cart", "Use Stripe test mode", "src/cart.ts (written)", "src/pay.ts (edited)", "README.md (written)", "passed: npm test", "Read: File not found"]) expect(s).toContain(kept);
    expect(s).not.toContain("failed: npm test");
    expect(s.match(/src\/cart\.ts \(written\)/g)).toHaveLength(1);
    expect(s.match(/## Files changed so far/g)).toHaveLength(1);
  });

  it("does not take the harness's own notes for requests, and does not grow without end", async () => {
    let history: CanonicalMessage[] = [user("Start"), user("<harness_reminder>carry on</harness_reminder>"), user("Note from Harness-Studio: x"), says("a")];
    for (let i = 0; i < 12; i++) history = await compact([...history, user("Step " + i + " " + "word ".repeat(200)), ...did("Write", { file_path: "f" + i + ".ts" }), says("b")]);
    const s = text(history[0]!);
    expect(s).not.toContain("carry on");
    expect(s).toContain("- Start");
    expect(s.length).toBeLessThan(9_000);
  });

  it("tells the next model what was done before the compaction", async () => {
    const history = await compact([user("Build a shop with a cart"), ...did("Write", { file_path: "src/cart.ts", content: "x" }), says("next")]);
    const h = buildHandoff({ sessionId: "s", workspaceRoot: "/nowhere", reason: "limit reached", history: [...history, ...did("Edit", { file_path: "src/pay.ts" })] });
    expect(h.objective).toBe("Build a shop with a cart");
    const note = renderHandoff(h);
    expect(note).toContain("src/cart.ts (written)");
    expect(note).toContain("src/pay.ts (edited)");
  });
});

async function compact(messages: CanonicalMessage[]): Promise<CanonicalMessage[]> {
  // A long last message: it alone fits, everything before it goes.
  const c = await compactHistory({ messages: [...messages, says("filler ".repeat(900))], ...small });
  return [c.summaryMessage, ...c.retained];
}
