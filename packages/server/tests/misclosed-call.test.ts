/** A command closed with the model's own markup is still read; cut-off or quoted ones are not. */
import { describe, expect, it } from "vitest";
import { parseReply } from "../src/router/cli-text.js";

const call = '<tool_call>{"name": "Write", "arguments": {"file_path": "a.js", "content": "if (x) { y(' + "'}'" + ') }"}}';
const own = "</｜DSML｜ parameter>\n</｜DSML｜ invoke>";

describe("a command with the wrong closing tag", () => {
  it("is read, and its markup does not stay in the text", () => {
    const r = parseReply(call + own);
    expect(r.calls).toEqual([{ name: "Write", args: { file_path: "a.js", content: "if (x) { y('}') }" } }]);
    expect(r.text).toBe("");
  });

  it("is read when several follow each other, closed or not", () => {
    const r = parseReply(call + own + "\n" + call + "</tool_call>" + call);
    expect(r.calls).toHaveLength(3);
  });

  it("is not made out of a cut-off command, or one the reply talks about", () => {
    expect(parseReply(call.slice(0, -3)).calls).toEqual([]);
    expect(parseReply('Reply like <tool_call>{"name": "Read", "arguments": {}} when you need a file.').calls).toEqual([]);
  });
});
