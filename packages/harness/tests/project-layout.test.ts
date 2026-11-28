/** The project's layout as a model is told it: its own folders and file names, nothing from packages or tool state. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { layoutSection, projectLayout } from "../src/context/project-layout.js";
import { DEFAULT_SYSTEM_PROMPT } from "../src/prompts/system-prompt.js";

const make = (root: string, file: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), "x");
};

describe("the project layout", () => {
  it("lists folders with their files, marks empty ones, and leaves out packages, data and hidden folders", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
    for (const f of ["README.md", "server/src/routes/auth.js", "server/src/app.js", "node_modules/a/i.js", ".git/config", "mysql-data/ib.dat", "client/dist/x.js"]) make(root, f);
    fs.mkdirSync(path.join(root, "server/src/controllers"));
    expect(projectLayout(root)).toEqual(["./ README.md", "server/src/ app.js", "server/src/controllers/ (empty)", "server/src/routes/ auth.js"]);
    expect(layoutSection(root)).toContain("one place for each kind");
  });

  it("is nothing for an empty folder, and long folders are cut", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
    expect(layoutSection(root)).toBeNull();
    for (let i = 0; i < 15; i++) make(root, "src/f" + String(i).padStart(2, "0") + ".js");
    expect(projectLayout(root)[0]).toContain("+3 more");
  });

  it("comes with rules for keeping it tidy", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toContain("Keeping the project tidy");
  });
});
