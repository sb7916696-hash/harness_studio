/**
 * Skills chosen for a task: the right one is found by what the prompt says, small talk finds none, a skill about a tool nobody
 * mentioned stays out, and only a skill the user installed (never one lying in a project folder) is loaded without being asked.
 */
import { describe, expect, it } from "vitest";
import type { ProjectStack } from "../src/context/project-stack.js";
import type { SkillBody } from "../src/skills/skills.js";
import { buildSkillCatalogForPrompt, skillsForTask, taskSkillNote } from "../src/skills/skill-router.js";
import { skillTool } from "../src/tools/skill.js";

const react: ProjectStack = { items: [{ name: "React", family: "frontend", evidence: "package.json" }], languages: ["TypeScript"], suggestedThinking: "medium" };
const skill = (id: string, description: string, over: Partial<SkillBody> = {}): SkillBody => ({ id, name: id, description, source: "user", baseDir: "/s/" + id, markdown: "# steps for " + id, files: [], autoinvoke: true, ...over });
const all = [
  skill("sql-optimization", "Diagnose slow SQL queries with query plans and indexes"),
  skill("docker-compose", "Define and run multi-container Docker applications"),
  skill("django-security", "Security review for Django settings and views"),
  skill("security-review", "Find security problems in code that handles input or secrets"),
  skill("docx", "Create, read and edit Word documents (.docx files)"),
  skill("google-analytics", "Read reports about visitors of a web site"),
  skill("react-forms", "Build forms in React components"),
];
const ids = (p: string) => skillsForTask(p, all, { stack: react }).map((f) => f.skill.id);

describe("skills for a task", () => {
  it("finds the one the prompt is about", () => {
    expect(ids("this sql query is slow, make it faster")[0]).toBe("sql-optimization");
    expect(ids("write a docker compose file for the database")[0]).toBe("docker-compose");
    expect(ids("make a word document with the minutes")[0]).toBe("docx");
  });

  it("finds none for small talk or a trivial edit", () => {
    for (const p of ["hi", "how are you today?", "fix the typo in readme", "rename x to count in utils.ts"]) expect(ids(p), p).toEqual([]);
  });

  it("leaves out a skill about a tool that neither the task nor the project has", () => {
    const found = ids("review the login code for security problems");
    expect(found).toContain("security-review");
    expect(found).not.toContain("django-security");
  });

  it("matches whole words: 'go' is not in 'google'", () => {
    expect(ids("write it in go")).toEqual([]);
  });

  it("loads a strong match by itself, and only names one that came with the project", () => {
    const sql = "this sql query is slow, make it faster";
    expect(taskSkillNote(skillsForTask(sql, all))).toContain("# steps for sql-optimization");
    const theirs = all.map((s) => ({ ...s, source: "project" as const }));
    const note = taskSkillNote(skillsForTask(sql, theirs))!;
    expect(note).toContain("sql-optimization");
    expect(note).not.toContain("# steps for");
    expect(taskSkillNote([])).toBeNull();
  });

  it("does not list a skill about another stack, and does not let one language fill the list", () => {
    const many = [...all, ...Array.from({ length: 9 }, (_, i) => skill("react-part-" + i, "Part " + i + " of React"))];
    const rows = buildSkillCatalogForPrompt(many, react, "/tmp")!;
    expect(rows).not.toContain("django-security");
    expect(rows.match(/id="react-/g)!.length).toBe(4);
    expect(rows).toContain("query");
  });

  it("the Skill tool searches by need and still loads by id", async () => {
    const tool = skillTool(() => all);
    const text = async (input: unknown) => JSON.stringify(await tool.execute(input as never, {} as never));
    expect(await text({ query: "slow sql query" })).toContain("sql-optimization");
    expect(await text({ id: "docx" })).toContain("steps for docx");
    expect(await text({})).toContain("needs an id");
  });
});
