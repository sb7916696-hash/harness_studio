import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseExportArgs, safeExportTarget, validateAddDir, writeExportFile } from "../src/commands/export-path.js";

const made: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "export-path-"));
  made.push(d);
  return d;
}
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

describe("safeExportTarget", () => {
  it("accepts a new .md inside the workspace and appends .md", () => {
    const ws = tmp();
    const ok = safeExportTarget([ws], "notes.md");
    expect(ok).toEqual({ ok: true, target: path.join(ws, "notes.md") });
    const noExt = safeExportTarget([ws], "sub/notes");
    expect(noExt.ok && noExt.target).toBe(path.join(ws, "sub", "notes.md"));
  });

  it("refuses .. and absolute paths outside the workspace", () => {
    const ws = tmp();
    const outside = tmp();
    expect(safeExportTarget([ws], "../escape.md").ok).toBe(false);
    expect(safeExportTarget([ws], path.join(outside, "x.md")).ok).toBe(false);
  });

  it("refuses a junction/symlink that points outside", () => {
    const ws = tmp();
    const outside = tmp();
    fs.symlinkSync(outside, path.join(ws, "link"), "junction");
    const v = safeExportTarget([ws], "link/x.md");
    expect(v.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, "x.md"))).toBe(false);
  });

  it("refuses to overwrite an existing file unless confirmed", () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, "package.json"), "{}");
    fs.writeFileSync(path.join(ws, "a.md"), "old");
    const refused = safeExportTarget([ws], "a.md");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toMatch(/--force/);
    expect(safeExportTarget([ws], "a.md", { overwrite: true }).ok).toBe(true);
    // package.json becomes package.json.md, never the real file
    const pkg = safeExportTarget([ws], "package.json");
    expect(pkg.ok && pkg.target).toBe(path.join(ws, "package.json.md"));
  });

  it("refuses .git, .harness and node_modules", () => {
    const ws = tmp();
    for (const d of [".git/hooks", ".harness", "node_modules/x"]) {
      fs.mkdirSync(path.join(ws, d), { recursive: true });
      expect(safeExportTarget([ws], d + "/pre-commit.md").ok, d).toBe(false);
    }
  });

  it.runIf(process.platform === "win32")("refuses drive-relative, UNC, device and stream names", () => {
    const ws = tmp();
    for (const n of ["C:foo.md", "\\\\server\\share\\x.md", "\\\\?\\C:\\x.md", "\\x.md", "a.md:stream", "con<x.md"]) {
      expect(safeExportTarget([ws], n).ok, n).toBe(false);
    }
  });

  it("writeExportFile is exclusive unless overwriting", () => {
    const ws = tmp();
    const file = path.join(ws, "o.md");
    writeExportFile(file, "one", false);
    expect(() => writeExportFile(file, "two", false)).toThrow();
    writeExportFile(file, "three", true);
    expect(fs.readFileSync(file, "utf-8")).toBe("three");
  });

  it("parses --force", () => {
    expect(parseExportArgs("a.md --force")).toEqual({ file: "a.md", overwrite: true });
    expect(parseExportArgs("a.md")).toEqual({ file: "a.md", overwrite: false });
    expect(parseExportArgs(undefined)).toEqual({ file: undefined, overwrite: false });
  });
});

describe("validateAddDir", () => {
  it("accepts a normal folder and returns its real path", () => {
    const d = tmp();
    const v = validateAddDir(d, d);
    expect(v.ok).toBe(true);
  });

  it("refuses missing paths and files", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "f.txt"), "x");
    expect(validateAddDir(d, "nope").ok).toBe(false);
    expect(validateAddDir(d, "f.txt").ok).toBe(false);
  });

  it("refuses the drive root and the home folder", () => {
    const d = tmp();
    expect(validateAddDir(d, path.parse(d).root).ok).toBe(false);
    expect(validateAddDir(d, os.homedir()).ok).toBe(false);
  });

  it("refuses protected locations under home", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, ".ssh", "keys"), { recursive: true });
    fs.mkdirSync(path.join(home, ".aws"));
    const cwd = tmp();
    expect(validateAddDir(cwd, path.join(home, ".ssh"), home).ok).toBe(false);
    expect(validateAddDir(cwd, path.join(home, ".ssh", "keys"), home).ok).toBe(false);
    expect(validateAddDir(cwd, path.join(home, ".aws"), home).ok).toBe(false);
    expect(validateAddDir(cwd, home, home).ok).toBe(false);
  });
});
