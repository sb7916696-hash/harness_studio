/**
 * S5 — workspace path guard: `fs.realpath` collapse (symlinks/junctions),
 * `..` traversal, UNC paths and alternate-drive escapes.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PathGuard } from "@harness-studio/harness";
import { tempRoot } from "./_helpers.js";

function setup() {
  const root = tempRoot("harness-path-guard-");
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "app.ts"), "export {};\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "do not read me\n");
  return { root, workspace, outside };
}

describe("S5 path guard", () => {
  it("allows files and traversal that RESOLVE inside the workspace", () => {
    const { workspace } = setup();
    const guard = new PathGuard(workspace);
    expect(guard.check("src/app.ts").inside).toBe(true);
    expect(guard.check(path.join(workspace, "src", "app.ts")).inside).toBe(true);
    expect(guard.check("src/../src/app.ts").inside).toBe(true);
    expect(guard.check("src/../../workspace/src/app.ts").inside).toBe(true);
    // A file that does not exist yet is judged by its existing parent.
    expect(guard.check("src/new-file.ts").inside).toBe(true);
  });

  it("blocks `..` traversal that resolves outside the workspace", () => {
    const { workspace } = setup();
    const guard = new PathGuard(workspace);
    const result = guard.check("../outside/secret.txt");
    expect(result.inside).toBe(false);
    expect(result.resolved).toBeDefined();
    expect(guard.check(path.join(workspace, "..", "outside", "secret.txt")).inside).toBe(false);
    expect(guard.check("src/../../outside/secret.txt").inside).toBe(false);
  });

  it("is not fooled by a sibling directory sharing a name prefix", () => {
    const { root, workspace } = setup();
    const evil = path.join(root, "workspace-evil");
    fs.mkdirSync(evil, { recursive: true });
    fs.writeFileSync(path.join(evil, "payload.txt"), "nope\n");
    const guard = new PathGuard(workspace);
    expect(guard.check(path.join(evil, "payload.txt")).inside).toBe(false);
  });

  it("collapses a junction/symlink that points outside the workspace", () => {
    const { workspace, outside } = setup();
    const link = path.join(workspace, "escape");
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      // Environments without symlink rights cannot exercise this control.
      console.warn("S5: skipping symlink case (no privilege): " + (error as Error).message);
      return;
    }
    const guard = new PathGuard(workspace);
    const result = guard.check(path.join("escape", "secret.txt"));
    expect(result.inside).toBe(false);
    expect(result.resolved?.toLowerCase()).toContain("outside");
    // The junction itself is outside too.
    expect(guard.check("escape").inside).toBe(false);
  });

  it("rejects UNC shares and alternate drives", () => {
    const { workspace } = setup();
    const guard = new PathGuard(workspace);
    if (process.platform === "win32") {
      expect(guard.check("\\\\server\\share\\payload.txt").inside).toBe(false);
      const otherDrive = path.parse(workspace).root.toLowerCase().startsWith("c:")
        ? "Z:\\payload.txt"
        : "C:\\payload.txt";
      expect(guard.check(otherDrive).inside).toBe(false);
    } else {
      expect(guard.check("/etc/passwd").inside).toBe(false);
    }
    // Relative paths that try to climb out through a UNC-ish name are resolved
    // against the root, never treated as shares.
    expect(guard.check("..\\..\\..\\etc\\passwd").inside).toBe(false);
  });

  it("honours extra roots (--add-dir) without widening everything", () => {
    const { root, workspace, outside } = setup();
    const extra = path.join(root, "extra");
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, "lib.ts"), "export {};\n");
    const guard = new PathGuard(workspace, [extra]);
    expect(guard.check(path.join(extra, "lib.ts")).inside).toBe(true);
    expect(guard.check(path.join(outside, "secret.txt")).inside).toBe(false);
  });
});
