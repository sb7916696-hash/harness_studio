import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PermissionEngine } from "../src/permissions/engine.js";
import { additionalDirectoryRoots } from "../src/permissions/additional-dirs.js";
import { modeDefaultEffect } from "../src/permissions/modes.js";

const tmp = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const writeCall = (file: string) => ({ toolCallId: "c1", toolName: "Write", isReadOnly: false, input: { file_path: file, content: "x" } });
const readCall = (file: string) => ({ toolCallId: "c2", toolName: "Read", isReadOnly: true, input: { file_path: file } });

describe("dontAsk mode: never prompts, denies what would have asked", () => {
  it("defaults read tools to allow and everything that would ask to deny", () => {
    expect(modeDefaultEffect("dontAsk", "read")).toBe("allow");
    expect(modeDefaultEffect("dontAsk", "edit")).toBe("deny");
    expect(modeDefaultEffect("dontAsk", "bash")).toBe("deny");
    expect(modeDefaultEffect("dontAsk", "web")).toBe("deny");
    expect(modeDefaultEffect("dontAsk", "desktop")).toBe("deny");
  });

  it("denies a workspace write instead of waiting for an answer nobody will give", async () => {
    const ws = tmp("perm-ws-");
    const engine = new PermissionEngine({ workspaceRoot: ws, mode: "dontAsk", sessionId: "s", loadPersistedRules: false });
    const res = await engine.check(writeCall(path.join(ws, "a.txt")));
    expect(res.allowed).toBe(false);
    expect(res.feedback).toMatch(/dontAsk mode/);
    expect((await engine.check(readCall(path.join(ws, "a.txt")))).allowed).toBe(true);
  });

  it("an explicit allow rule still lets a call through", async () => {
    const ws = tmp("perm-ws-");
    const engine = new PermissionEngine({
      workspaceRoot: ws, mode: "dontAsk", sessionId: "s", loadPersistedRules: false,
      rules: [{ toolPattern: "Write", effect: "allow", source: "session" }],
    });
    expect((await engine.check(writeCall(path.join(ws, "a.txt")))).allowed).toBe(true);
  });

  it("a protected file in a shell command is denied rather than asked", async () => {
    const ws = tmp("perm-ws-");
    const engine = new PermissionEngine({
      workspaceRoot: ws, mode: "dontAsk", sessionId: "s", loadPersistedRules: false,
      rules: [{ toolPattern: "Bash", effect: "allow", source: "session" }],
    });
    const res = await engine.check({ toolCallId: "c3", toolName: "Bash", isReadOnly: false, input: { command: "cat .env" } });
    expect(res.allowed).toBe(false);
    expect(res.feedback).toMatch(/dontAsk mode/);
  });
});

describe("additionalDirectories setting", () => {
  it("reads the user's, the trusted folder's and the managed file's folders, expanding ~", () => {
    const home = tmp("perm-home-");
    const root = tmp("perm-root-");
    const managed = path.join(tmp("perm-managed-"), "managed-settings.json");
    fs.mkdirSync(path.join(home, ".harness"), { recursive: true });
    fs.mkdirSync(path.join(root, ".harness"), { recursive: true });
    fs.writeFileSync(path.join(home, ".harness", "settings.json"), JSON.stringify({ additionalDirectories: ["~/shared", "/abs/user"] }));
    fs.writeFileSync(path.join(root, ".harness", "settings.json"), JSON.stringify({ additionalDirectories: ["../sibling", "/abs/project"] }));
    fs.writeFileSync(managed, JSON.stringify({ additionalDirectories: ["/abs/managed"] }));
    const roots = additionalDirectoryRoots(root, home, true, managed);
    expect(roots).toContain(path.join(home, "shared"));
    expect(roots).toContain(path.resolve("/abs/user"));
    expect(roots).toContain(path.resolve(root, "../sibling"));
    expect(roots).toContain(path.resolve("/abs/project"));
    expect(roots).toContain(path.resolve("/abs/managed"));
  });

  it("the folder's own entries are ignored until the folder is trusted", () => {
    const home = tmp("perm-home-");
    const root = tmp("perm-root-");
    const managed = path.join(tmp("perm-managed-"), "managed-settings.json");
    fs.mkdirSync(path.join(root, ".harness"), { recursive: true });
    fs.writeFileSync(path.join(root, ".harness", "settings.json"), JSON.stringify({ additionalDirectories: ["/abs/project"] }));
    expect(additionalDirectoryRoots(root, home, false, managed)).toEqual([]);
    expect(additionalDirectoryRoots(root, home, true, managed)).toEqual([path.resolve("/abs/project")]);
  });

  it("a folder listed in settings needs no approval for writes", () => {
    const ws = tmp("perm-ws-");
    const other = tmp("perm-other-");
    const engine = new PermissionEngine({ workspaceRoot: ws, mode: "acceptEdits", sessionId: "s", loadPersistedRules: false, extraRoots: [other] });
    expect(engine.evaluate(writeCall(path.join(other, "a.txt"))).type).toBe("allow");
  });
});
