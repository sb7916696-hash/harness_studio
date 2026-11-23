/**
 * Phase 8 A + C: task analysis (five-level class from the work's factors, brain reconciliation under the rules)
 * and the structured prompt (verbatim request, version, hash, no silent requirements).
 */
import { describe, expect, it } from "vitest";
import { analyzeTask, minLevelFor, opinionFromRating, reconcileBrain } from "../src/router/task-analysis.js";
import { buildTaskPrompt, keepsRequestVerbatim, PROMPT_TEMPLATE_VERSION } from "../src/router/prompt-builder.js";

const IDX = ["low", "medium", "high", "max", "extra"] as const;

describe("complexity comes from the work, not the prompt length", () => {
  it("a typo fix is LOW", () => {
    const a = analyzeTask("Fix the typo in README.md");
    expect(a.complexity).toBe("low");
    expect(a.difficulty).toBe("easy");
  });

  it("a very long prompt with no complexity factor does not rise above MEDIUM", () => {
    const long = "Please keep in mind that this is a pleasant day. ".repeat(80);
    const a = analyzeTask(long);
    expect(["low", "medium"]).toContain(a.complexity);
    expect(a.factors.context).toBeLessThanOrEqual(1);
  });

  it("a short prompt about a production database migration is critical and never LOW", () => {
    const a = analyzeTask("Migrate the production database schema");
    expect(a.critical).toBe(true);
    expect(["medium", "high", "max", "extra"]).toContain(a.complexity);
    expect(a.minLevel).toBe(a.complexity);
  });

  it("a wide, reasoning-heavy, tested, high-impact task reaches MAX or EXTRA", () => {
    const a = analyzeTask("Redesign the authentication architecture across the whole codebase to remove a race condition in the distributed session store, migrate the database, add end-to-end tests and regression coverage for production.");
    expect(["max", "extra"]).toContain(a.complexity);
    expect(a.requiredCapabilities).toContain("deep-reasoning");
    expect(a.verificationRequirements.length).toBeGreaterThan(0);
  });

  it("classes rise as factors are added", () => {
    const small = analyzeTask("rename a variable in src/a.ts");
    const mid = analyzeTask("implement a parser for src/a.ts, src/b.ts and src/c.ts and write tests");
    const big = analyzeTask("refactor the whole codebase architecture, migrate the database and add end-to-end tests for production");
    expect(IDX.indexOf(small.complexity)).toBeLessThan(IDX.indexOf(mid.complexity));
    expect(IDX.indexOf(mid.complexity)).toBeLessThanOrEqual(IDX.indexOf(big.complexity));
  });

  it("extracts objective, files, constraints, time constraint and list deliverables", () => {
    const a = analyzeTask("Add a retry option to src/http.ts within 30 minutes. Do not add new dependencies.\n- keep the API\n- add a test");
    expect(a.objective).toMatch(/retry option/);
    expect(a.projectContext.files).toContain("src/http.ts");
    expect(a.constraints.join(" ")).toMatch(/Do not add new dependencies/i);
    expect(a.timeConstraint).toMatchObject({ minutes: 30 });
    expect(a.deliverables).toContain("keep the API");
  });

  it("low confidence when nothing was read", () => {
    expect(analyzeTask("hmm").confidence).toBeLessThanOrEqual(0.5);
  });

  it("minimum level: one under the class for MAX/EXTRA, the class itself otherwise and for critical tasks", () => {
    expect(minLevelFor("extra", false)).toBe("max");
    expect(minLevelFor("max", false)).toBe("high");
    expect(minLevelFor("high", false)).toBe("high");
    expect(minLevelFor("extra", true)).toBe("extra");
  });
});

describe("the brain advises, the rules decide", () => {
  const rules = analyzeTask("implement a parser for src/a.ts, src/b.ts and src/c.ts and write tests");
  const critical = analyzeTask("Migrate the production database schema and delete the old tables");

  it("accepts a one-step raise with enough confidence", () => {
    const up = IDX[Math.min(4, IDX.indexOf(rules.complexity) + 1)]!;
    const r = reconcileBrain(rules, { complexity: up, confidence: 0.9 });
    expect(r.complexity).toBe(up);
    expect(r.source).toBe("rules+brain");
    expect(r.brain?.accepted).toBe(true);
  });

  it("ignores invalid levels, missing or low confidence, and out-of-range confidence", () => {
    for (const op of [{ complexity: "godlike", confidence: 0.9 }, { complexity: "max" }, { complexity: "max", confidence: 0.3 }, { complexity: "max", confidence: 7 }, { complexity: 5, confidence: 0.9 }]) {
      const r = reconcileBrain(rules, op);
      expect(r.complexity).toBe(rules.complexity);
      expect(r.source).toBe("rules");
      expect(r.brain?.accepted).toBe(false);
    }
  });

  it("never moves more than one level", () => {
    const r = reconcileBrain(analyzeTask("fix the typo in README.md"), { complexity: "extra", confidence: 0.99 });
    expect(r.complexity).toBe("low");
    expect(r.brain?.note).toMatch(/limit 1/);
  });

  it("a critical task is never lowered, whatever the confidence", () => {
    const lower = IDX[Math.max(0, IDX.indexOf(critical.complexity) - 1)]!;
    const r = reconcileBrain(critical, { complexity: lower, confidence: 0.99 });
    expect(r.complexity).toBe(critical.complexity);
    expect(r.minLevel).toBe(critical.minLevel);
  });

  it("lowering needs higher confidence than raising", () => {
    const big = analyzeTask("refactor the whole codebase and add tests");
    const lower = IDX[Math.max(0, IDX.indexOf(big.complexity) - 1)]!;
    expect(lower).not.toBe(big.complexity);
    expect(reconcileBrain(big, { complexity: lower, confidence: 0.65 }).complexity).toBe(big.complexity);
    expect(reconcileBrain(big, { complexity: lower, confidence: 0.9 }).complexity).toBe(lower);
  });

  it("null opinion leaves the rules untouched and the input is never mutated", () => {
    const before = JSON.stringify(rules);
    expect(reconcileBrain(rules, null)).toBe(rules);
    reconcileBrain(rules, { complexity: "max", confidence: 0.9 });
    expect(JSON.stringify(rules)).toBe(before);
  });

  it("maps the existing brain hook's rating to an opinion", () => {
    expect(opinionFromRating("hard", 0.8)).toMatchObject({ complexity: "high", confidence: 0.8 });
  });
});

describe("the structured task prompt", () => {
  const request = "Add a retry option to src/http.ts.\nDo not add new dependencies.\n- keep the API\n- add a test";
  const a = analyzeTask(request);

  it("keeps the original request verbatim, in full", () => {
    expect(keepsRequestVerbatim(buildTaskPrompt(a), request)).toBe(true);
  });

  it("has every required section and records version and hash", () => {
    const p = buildTaskPrompt(a, { projectContext: "TypeScript monorepo", relevantFiles: ["src/retry.ts"], verifyCommand: "npm test" });
    expect(p.sections).toEqual(expect.arrayContaining(["Objective", "User request (verbatim)", "User requirements", "Project context", "Relevant files", "Required implementation", "Constraints", "Expected output", "Testing instructions", "Verification requirements"]));
    expect(p.version).toBe(PROMPT_TEMPLATE_VERSION);
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.text).toContain("src/retry.ts");
    expect(p.text).toContain("`npm test`");
  });

  it("is deterministic: the same input gives the same hash; a change gives another", () => {
    expect(buildTaskPrompt(a).hash).toBe(buildTaskPrompt(a).hash);
    expect(buildTaskPrompt(a, { projectContext: "other" }).hash).not.toBe(buildTaskPrompt(a).hash);
  });

  it("adds no silent requirement: constraints come only from the request", () => {
    const p = buildTaskPrompt(analyzeTask("Explain what src/a.ts does"));
    expect(p.text).toMatch(/Constraints\nNone stated in the request/);
    expect(p.text).not.toMatch(/you must also/i);
  });

  it("harness-generated text is in its own labelled section", () => {
    expect(buildTaskPrompt(a, { continuation: "Resume with the remaining work." }).text).toMatch(/## Continuation \(harness-generated\)\nResume/);
  });
});
