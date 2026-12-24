import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assembleSystemPrompt } from "../src/prompts/assembly.js";
import { DEFAULT_SYSTEM_PROMPT, withoutTodoSection } from "../src/prompts/system-prompt.js";

describe("todo planning guidance", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-todos-"));

  it("carries the planning section when TodoWrite is available", () => {
    const prompt = assembleSystemPrompt({ workspaceRoot: dir, userHome: dir, hasTodos: true }).systemPrompt;
    expect(prompt).toContain("# Planning with todos");
    expect(prompt).toContain("Skip TodoWrite for small talk");
  });

  it("leaves it out when the run has no TodoWrite to call", () => {
    const prompt = assembleSystemPrompt({ workspaceRoot: dir, userHome: dir, hasTodos: false }).systemPrompt;
    expect(prompt).not.toContain("# Planning with todos");
    expect(prompt).not.toContain("TodoWrite");
    // Everything else stays: dropping the section must not truncate the identity block.
    expect(prompt).toContain("# Operating principles");
    expect(prompt).toContain("# Consequences that follow automatically");
  });

  it("keeps the section by default, so a caller that forgets the flag loses nothing", () => {
    const prompt = assembleSystemPrompt({ workspaceRoot: dir, userHome: dir }).systemPrompt;
    expect(prompt).toContain("# Planning with todos");
  });

  it("cuts exactly one section and leaves no blank-line scar", () => {
    const cut = withoutTodoSection(DEFAULT_SYSTEM_PROMPT);
    expect(cut).not.toContain("# Planning with todos");
    expect(cut).not.toMatch(/\n{3,}/);
    expect(cut.startsWith("# Operating principles") || cut.startsWith("You are Harness-Studio")).toBe(true);
  });
});
