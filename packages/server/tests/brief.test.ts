/**
 * The part of THE-VEL's system prompt written for each prompt, and that every model gets THE-VEL's
 * system prompt with it: direct models in their request, CLI models in their prompt.
 */
import { describe, expect, it } from "vitest";
import { taskBrief, taskKind } from "../src/router/brief.js";
import { systemPart, textModePrompt } from "../src/router/cli-text.js";
import { ratePrompt } from "../src/router/rate.js";

describe("the task section, made from the prompt", () => {
  it("knows the kind of problem", () => {
    expect(taskKind("fix the crash in login.ts when the password is empty")).toBe("bug fix");
    expect(taskKind("refactor the router to use dependency injection")).toBe("refactor");
    expect(taskKind("add a dark mode toggle to the settings page")).toBe("new feature");
    expect(taskKind("why does the build take so long?")).toBe("question");
    expect(taskKind("write unit tests for parser.py")).toBe("tests");
  });

  it("says how to work it, how big it is, and where to start", () => {
    const prompt = "fix the crash in src/login.ts when the password is empty";
    const brief = taskBrief(prompt, ratePrompt(prompt));
    expect(brief).toMatch(/^# This task/);
    expect(brief).toContain("Kind: bug fix.");
    expect(brief).toContain("Find the cause before changing anything");
    expect(brief).toContain("src/login.ts");
    expect(brief).toContain("THE-VEL is the harness");
  });
});

describe("THE-VEL's system prompt reaches CLI models", () => {
  it("whole when it fits, with its start and end kept when it doesn't", () => {
    expect(systemPart("short")).toBe("short");
    const long = "START " + "x".repeat(30_000) + " # This task END";
    const part = systemPart(long);
    expect(part.length).toBeLessThan(14_000);
    expect(part.startsWith("START")).toBe(true);
    expect(part.endsWith("# This task END")).toBe(true);
  });

  it("is in the CLI's prompt; the CLI's own tools are off unless the user let it edit files", () => {
    const req = { model: "m", system: "You are THE-VEL.\n\n# This task\nKind: bug fix.", tools: [], messages: [{ id: "1", role: "user" as const, blocks: [{ kind: "text" as const, text: "hi" }] }] };
    const prompt = textModePrompt(req);
    expect(prompt).toContain("THE-VEL's system prompt:\nYou are THE-VEL.");
    expect(prompt).toContain("Kind: bug fix.");
    // Harness-owned writes (the default): told plainly, or agy tries to act, is denied, and says nothing.
    expect(prompt).toMatch(/Do NOT use any tool of your own/);
    // Direct file access allowed for this agent: it may act, and must say what it changed.
    expect(textModePrompt(req, false, true)).toMatch(/say exactly what you changed/);
  });
});
