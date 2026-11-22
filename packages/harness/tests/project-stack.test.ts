import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeProjectStack, describeStack } from "../src/context/project-stack.js";
import { resolveThinking, thinkingForTask } from "../src/routing/thinking.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-stack-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, text = "") => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const names = () => analyzeProjectStack(dir).items.map((i) => i.name).sort();

describe("analyzeProjectStack", () => {
  it("finds every part of a polyglot project", () => {
    put("engine/Cargo.toml", "[package]");
    put("engine/src/main.rs");
    put("native/CMakeLists.txt");
    put("native/src/a.cpp");
    put("native/src/b.cpp");
    put("api/requirements.txt", "fastapi==0.110\ntorch>=2\npsycopg2-binary\n");
    put("api/main.py");
    put("web/package.json", JSON.stringify({ dependencies: { react: "19", next: "15", "better-sqlite3": "12" }, devDependencies: { tailwindcss: "4" } }));
    put("web/tsconfig.json", "{}");
    put("web/app/page.tsx");
    put("Dockerfile");
    put("node_modules/huge/index.js");
    const stack = analyzeProjectStack(dir);
    expect(names()).toEqual(expect.arrayContaining(["Rust", "CMake", "C++", "Python", "FastAPI", "PyTorch", "PostgreSQL", "React", "Next.js", "SQLite", "Tailwind", "TypeScript", "Docker"]));
    expect(stack.languages[0]).toBe("C++");
    expect(stack.suggestedThinking).toBe("high");
    expect(describeStack(stack)).toContain("systems: ");
  });

  it("a small website asks for little", () => {
    put("index.html");
    put("style.css");
    const stack = analyzeProjectStack(dir);
    expect(stack.languages).toEqual(["HTML/CSS"]);
    expect(stack.suggestedThinking).toBe("low");
  });

  it("an empty folder has no stack", () => {
    expect(describeStack(analyzeProjectStack(dir))).toBeNull();
  });
});

describe("thinking level", () => {
  it("goes up for architecture and concurrency, down for chores", () => {
    expect(thinkingForTask("Design the system architecture for the IPC layer")).toBe("high");
    expect(thinkingForTask("Fix this race condition in the worker pool")).toBe("high");
    expect(thinkingForTask("Write a commit message")).toBe("low");
    expect(thinkingForTask("Add a /users endpoint with validation")).toBe("medium");
  });

  it("systems code lifts ordinary work, and a fixed setting wins over auto", () => {
    const rust = { items: [{ name: "Rust", family: "systems" as const, evidence: "Cargo.toml" }], languages: ["Rust"], suggestedThinking: "high" as const };
    expect(thinkingForTask("Add a config loader", rust)).toBe("high");
    expect(resolveThinking("low", "Design the architecture", rust)).toBe("low");
    expect(resolveThinking("auto", "Write a commit message", rust)).toBe("low");
    expect(resolveThinking(undefined, "anything")).toBeUndefined();
  });
});
