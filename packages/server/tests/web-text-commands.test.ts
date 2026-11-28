/** How the chat folds away a command a model wrote into its reply (web/src/lib/text-commands.ts). */
import { describe, expect, it } from "vitest";
import { commandBlockAt } from "../../web/src/lib/text-commands.js";

describe("a command written into a reply, as the chat shows it", () => {
  it("is one folded block, kept exactly as written, named by its tool and file", () => {
    const lines = ["Writing it now.", '<tool_call>{"name": "Write", "arguments": {"content": "const a = `x`;', 'const b = 2;", "file_path": "server/src/a.js"}}</tool_call>', "Done."];
    const got = commandBlockAt(lines, 1)!;
    expect(got.next).toBe(3);
    expect(got.block.title).toBe("Write server/src/a.js");
    expect(got.block.raw).toContain("`x`");
    expect(commandBlockAt(lines, 0)).toBeNull();
    expect(commandBlockAt(lines, 3)).toBeNull();
  });

  it("covers the function form and one that is still arriving", () => {
    const fn = ["<tool_call>", "<function=Bash>", "<parameter=command>", "ls -la", "</parameter>", "</function>", "</tool_call>", "after"];
    expect(commandBlockAt(fn, 0)).toMatchObject({ next: 7, block: { title: "Bash ls -la" } });
    expect(commandBlockAt(['<tool_call>{"name": "Write", "arguments": {"content": "half'], 0)).toMatchObject({ next: 1, block: { title: "Write" } });
  });
});
