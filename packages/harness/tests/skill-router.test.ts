/**
 * Skill Router: the system prompt only advertises skills that fit the project, so a
 * matched skill appears and an unrelated one (and a skill that is not auto-invokable)
 * stays out. Everything else in the prompt is untouched — only skills are filtered.
 */
import { describe, expect, it } from "vitest";
import { analyzeSkillRelevance, buildSkillCatalogForPrompt, filterRelevantSkills } from "../src/skills/skill-router.js";
import type { ProjectStack } from "../src/context/project-stack.js";
import type { SkillBody } from "../src/skills/skills.js";

const stack: ProjectStack = {
  items: [
    { name: "Node.js", family: "backend", evidence: "package.json" },
    { name: "React", family: "frontend", evidence: "package.json" },
  ],
  languages: ["TypeScript", "JavaScript"],
  suggestedThinking: "medium",
};

const skill = (id: string, description: string, autoinvoke = true): SkillBody => ({
  id,
  name: id,
  description,
  source: "project",
  baseDir: "/tmp",
  markdown: "# " + id,
  files: [],
  autoinvoke,
});

describe("skill router", () => {
  it("keeps a skill that matches the detected stack and drops an unrelated one", () => {
    const bodies = [
      skill("react-debugging", "debug a React component and fix its tests"),
      skill("woodworking", "build a bookshelf by hand"),
    ];
    const relevant = filterRelevantSkills(bodies, stack, "/tmp");
    expect(relevant.map((s) => s.id)).toEqual(["react-debugging"]);
  });

  it("never routes a skill that is not auto-invokable", () => {
    const bodies = [skill("react-debugging", "debug a React component and fix its tests", false)];
    expect(filterRelevantSkills(bodies, stack, "/tmp")).toEqual([]);
  });

  it("emits a labeled catalog row with its relevance score and reasons", () => {
    const rows = buildSkillCatalogForPrompt([skill("react-debugging", "debug a React component and fix its tests")], stack, "/tmp");
    expect(rows).not.toBeNull();
    expect(rows!).toContain('<skill id="react-debugging"');
    expect(rows!).toContain("relevance=");
    expect(rows!).toContain("reasons:");
  });

  it("returns nothing when no skill fits, so the prompt gets no empty section", () => {
    expect(buildSkillCatalogForPrompt([skill("woodworking", "build a bookshelf")], stack, "/tmp")).toBeNull();
    expect(analyzeSkillRelevance([skill("woodworking", "build a bookshelf")], stack, "/tmp")).toEqual([]);
  });
});
