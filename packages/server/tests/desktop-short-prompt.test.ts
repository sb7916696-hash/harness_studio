/** What a desktop app is sent: a short set of rules, and in a chat it still has open only what is new. */
import { DEFAULT_SYSTEM_PROMPT } from "@harness-studio/harness";
import { describe, expect, it } from "vitest";
import { followUpPrompt, lostItsStart, shortSystem, textModePrompt } from "../src/router/cli-text.js";

const text = (id: string, role: "user" | "assistant", t: string) => ({ id, role, blocks: [{ kind: "text" as const, text: t }] });
const tool = (name: string) => ({ name, description: name + " does its work. ".repeat(12), parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } });

describe("the prompt for a chat window", () => {
  const system = DEFAULT_SYSTEM_PROMPT.trimEnd() + "\n\n# Project memory (AGENTS.md)\nUse tabs, never spaces.\n\n# Environment\nWorkspace: C:/work";

  it("keeps what belongs to the project and drops the general rules", () => {
    const got = shortSystem(system);
    expect(got).toContain("Use tabs, never spaces.");
    expect(got).toContain("Workspace: C:/work");
    expect(got).toContain("read a file before you change it");
    expect(got).not.toContain("# Operating principles");
    expect(got.length).toBeLessThan(1_500);
  });

  it("names every tool, and describes the main ones", () => {
    const req = { model: "m", system, tools: ["Write", "Bash", "Browser", "Memory"].map(tool), messages: [text("1", "user", "Build it")] } as never;
    const short = textModePrompt(req, false, false, null, true);
    expect(short).toContain("- Write(path: string): Write does");
    expect(short).toContain("Browser(path: string); Memory(path: string)");
    expect(short).not.toContain("Browser does its work");
    expect(short).toContain("USER: Build it");
    expect(short.length).toBeLessThan(textModePrompt(req).length / 2);
  });

  it("holds only the results in the next step of the same chat", () => {
    const got = followUpPrompt([text("2", "assistant", "my own earlier words"), { id: "3", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t", content: [{ kind: "text", text: "2 tests failed" }], isError: true }] }] as never, true);
    expect(got).toContain("RESULT (error): 2 tests failed");
    expect(got).not.toContain("my own earlier words");
    expect(got).toContain("File: path");
  });

  it("asks a chat app for all files at once", () => {
    const req = { model: "m", system, tools: [tool("Write")], messages: [text("1", "user", "Build it")] } as never;
    expect(textModePrompt(req, false, false, null, true)).toContain("every file with its full contents");
    expect(textModePrompt(req)).toContain("up to four Write commands");
  });

  it("knows a reply whose beginning is missing", () => {
    expect(lostItsStart('"}}</tool_call>')).toBe(true);
    expect(lostItsStart('<tool_call>{"name":"Bash","arguments":{}}</tool_call>')).toBe(false);
    expect(lostItsStart("All tests pass.")).toBe(false);
  });
});
