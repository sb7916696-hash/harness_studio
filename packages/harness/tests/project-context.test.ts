/**
 * Per-project context: what carries from one session to the next, and what must not.
 *
 * The value of this record is that every line in it is true. These tests hold it to that: it
 * learns from real tool activity, ignores small talk, survives being read back after a model
 * switch, and refuses a file that belongs to another project or schema.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  emptyContext,
  isSubstantive,
  lastUserRequest,
  projectContextFile,
  projectContextSection,
  projectKey,
  readProjectContext,
  recordTurn,
  writeProjectContext,
} from "../src/context/project-context.js";
import { notesFromTurn, readTurnFacts } from "../src/context/turn-facts.js";
import type { CanonicalMessage } from "@harness-studio/shared";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* best-effort */
    }
  }
});

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ctx-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const user = (text: string): CanonicalMessage => ({ id: "u", role: "user", blocks: [{ kind: "text", text }] });

describe("what counts as the project's objective", () => {
  it("ignores greetings and acknowledgements", () => {
    for (const text of ["hi", "hello", "ok", "thanks!", "continue", "yes", "go on"]) {
      expect(isSubstantive(text)).toBe(false);
    }
  });

  it("keeps a real request", () => {
    expect(isSubstantive("add a dark theme to the settings page")).toBe(true);
    expect(isSubstantive("fix the failing desktop test")).toBe(true);
  });
});

describe("recording a turn", () => {
  const ws = "C:/work/bird-site";

  it("takes the objective from the first real request, not from small talk", () => {
    let ctx = emptyContext(ws);
    ctx = recordTurn(ctx, { request: "hi" });
    expect(ctx.objective).toBe("");
    ctx = recordTurn(ctx, { request: "build a small page about birds" });
    expect(ctx.objective).toBe("build a small page about birds");
    // A later request is the last request, not a replacement objective.
    ctx = recordTurn(ctx, { request: "now add a footer to that page please" });
    expect(ctx.objective).toBe("build a small page about birds");
    expect(ctx.lastRequest).toBe("now add a footer to that page please");
  });

  it("keeps one copy of the same decision", () => {
    let ctx = emptyContext(ws);
    ctx = recordTurn(ctx, { request: "set up the build", decisions: [{ decision: "use Vite", why: "fast and already installed", at: 1 }] });
    ctx = recordTurn(ctx, { request: "carry on", decisions: [{ decision: "use Vite", why: "", at: 2 }] });
    expect(ctx.decisions).toHaveLength(1);
    expect(ctx.decisions[0]?.why).toBe("fast and already installed");
  });

  it("orders touched files by recency without duplicating them", () => {
    let ctx = emptyContext(ws);
    ctx = recordTurn(ctx, { request: "write the page", touched: ["index.html", "style.css"] });
    ctx = recordTurn(ctx, { request: "adjust the page", touched: ["index.html"] });
    expect(ctx.touched).toEqual(["style.css", "index.html"]);
  });

  it("reflects the todo list in the work state", () => {
    const ctx = recordTurn(emptyContext(ws), {
      request: "build the site",
      todos: [
        { id: "1", content: "write the page", status: "completed", seq: 1 } as never,
        { id: "2", content: "add the footer", status: "in_progress", seq: 2 } as never,
        { id: "3", content: "publish it", status: "pending", seq: 3 } as never,
      ],
    });
    expect(ctx.workState.completed).toEqual(["write the page"]);
    expect(ctx.workState.inProgress).toEqual(["add the footer"]);
    expect(ctx.workState.pending).toEqual(["publish it"]);
  });
});

describe("surviving a new session", () => {
  it("reads back exactly what was written", () => {
    const home = tempHome();
    const ws = "C:/work/bird-site";
    let ctx = recordTurn(emptyContext(ws), { request: "build a small page about birds", touched: ["index.html"], sessionId: "s1" });
    ctx = recordTurn(ctx, { request: "add a footer", notes: ["`npm test` fails: no test files"], sessionId: "s2" });
    writeProjectContext(ctx, home);
    const back = readProjectContext(ws, home);
    expect(back.objective).toBe("build a small page about birds");
    expect(back.lastRequest).toBe("add a footer");
    expect(back.notes).toEqual(["`npm test` fails: no test files"]);
    expect(back.sessions).toEqual(["s1", "s2"]);
    expect(back.touched).toEqual(["index.html"]);
  });

  it("gives each project its own file", () => {
    const home = tempHome();
    expect(projectContextFile("C:/a", home)).not.toBe(projectContextFile("C:/b", home));
    // The same folder, written with other separators or case, is the same project.
    expect(projectKey("C:/Work/X")).toBe(projectKey("C:\\work\\x"));
  });

  it("ignores a file that belongs to another project", () => {
    const home = tempHome();
    writeProjectContext(recordTurn(emptyContext("C:/a"), { request: "build a small page about birds" }), home);
    const other = readProjectContext("C:/b", home);
    expect(other.objective).toBe("");
  });

  it("ignores a file in an unknown schema rather than half-reading it", () => {
    const home = tempHome();
    const file = projectContextFile("C:/a", home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 99, workspace: "C:/a", objective: "old format" }), "utf-8");
    expect(readProjectContext("C:/a", home).objective).toBe("");
  });

  it("starts empty when there is no file at all", () => {
    expect(readProjectContext("C:/never-written", tempHome()).objective).toBe("");
  });
});

describe("the prompt section", () => {
  it("says nothing when there is nothing real to say", () => {
    expect(projectContextSection(emptyContext("C:/x"))).toBe("");
  });

  it("is a record, not a set of headings with blanks", () => {
    const ctx = recordTurn(emptyContext("C:/x"), { request: "build a small page about birds" });
    const section = projectContextSection(ctx);
    expect(section).toContain("build a small page about birds");
    expect(section).toContain("# Where this project stands");
    expect(section).not.toMatch(/## .*\n\s*\n\s*$/);
  });

  it("stays bounded however much has accumulated", () => {
    const ctx = emptyContext("C:/x");
    ctx.objective = "a project";
    for (let i = 0; i < 200; i++) ctx.notes.push("note number " + i + " " + "x".repeat(180));
    for (let i = 0; i < 100; i++) ctx.decisions.push({ decision: "decision " + i, why: "reason", at: i });
    expect(projectContextSection(ctx).length).toBeLessThan(9000);
  });
});

describe("reading facts from the transcript", () => {
  const history = (): CanonicalMessage[] => [
    user("add a footer to the page"),
    { id: "a1", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t1", toolName: "Edit", input: { file_path: "src/index.html" } }] },
    { id: "r1", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t1", isError: false, content: [{ kind: "text", text: "ok" }] }] },
    { id: "a2", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t2", toolName: "Edit", input: { file_path: "src/missing.html" } }] },
    { id: "r2", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t2", isError: true, content: [{ kind: "text", text: "file does not exist\nsecond line" }] }] },
    { id: "a3", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t3", toolName: "Bash", input: { command: "npm test" } }] },
    { id: "r3", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t3", isError: true, content: [{ kind: "text", text: "1 test failed: expected 2 got 3" }] }] },
  ];

  it("takes touched files only from edits that succeeded", () => {
    const facts = readTurnFacts(history());
    expect(facts.touched).toEqual(["src/index.html"]);
    expect(facts.request).toBe("add a footer to the page");
  });

  it("records a failing test command as a note worth keeping", () => {
    const notes = notesFromTurn(readTurnFacts(history()));
    expect(notes.join(" ")).toContain("npm test");
    expect(notes.join(" ")).toContain("1 test failed");
  });

  it("does not turn a single transient tool failure into a note", () => {
    const facts = readTurnFacts(history());
    expect(notesFromTurn(facts).join(" ")).not.toContain("does not exist");
  });

  it("keeps a failure that keeps repeating", () => {
    const twice: CanonicalMessage[] = [user("fix the build")];
    for (const n of [1, 2]) {
      twice.push({ id: "a" + n, role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "x" + n, toolName: "Read", input: { file_path: "nope.ts" } }] });
      twice.push({ id: "r" + n, role: "user", blocks: [{ kind: "tool_result", toolUseId: "x" + n, isError: true, content: [{ kind: "text", text: "no such file or directory" }] }] });
    }
    expect(notesFromTurn(readTurnFacts(twice)).join(" ")).toContain("no such file or directory");
  });

  it("never mistakes a compaction summary for the user's request", () => {
    expect(lastUserRequest([{ id: "c", role: "user", blocks: [{ kind: "text", text: "[Context compaction summary — history collapsed]\n## Goal\nx" }] }])).toBe("");
  });
});
