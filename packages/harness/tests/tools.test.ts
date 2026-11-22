import { resolveShell } from "../src/shell.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuiltinTools } from "../src/tools/index.js";
import type { BuiltinTool, ToolContext } from "../src/tools/registry.js";
import { ProcessRegistry } from "../src/loop/cancellation.js";

let tmp = "";
let ctx: ToolContext;
let tools: BuiltinTool[];

const byName = (name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error("missing tool " + name);
  return t;
};
const run = async (name: string, input: unknown) => byName(name).execute(input, ctx);

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-tools-"));
  tools = createBuiltinTools();
  ctx = {
    workspaceRoot: tmp,
    readFiles: new Map(),
    signal: new AbortController().signal,
    processes: new ProcessRegistry(),
  };
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

describe("Read", () => {
  it("returns cat -n numbered lines", async () => {
    await fsp.writeFile(path.join(tmp, "a.txt"), "one\ntwo\nthree\n", "utf-8");
    const out = await run("Read", { file_path: "a.txt" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("     1\tone");
    expect(out.text).toContain("     3\tthree");
  });
  it("supports offset/limit windows", async () => {
    await fsp.writeFile(path.join(tmp, "b.txt"), "1\n2\n3\n4\n5\n", "utf-8");
    const out = await run("Read", { file_path: "b.txt", offset: 2, limit: 2 });
    expect(out.text.split("\n")).toHaveLength(2);
    expect(out.text).toContain("     2\t2");
  });
  it("errors on missing files and directories", async () => {
    expect((await run("Read", { file_path: "nope.txt" })).isError).toBe(true);
    expect((await run("Read", { file_path: "." })).isError).toBe(true);
  });
  it("refuses paths outside the workspace", async () => {
    const out = await run("Read", { file_path: path.join(os.tmpdir(), "outside.txt") });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("escapes the workspace root");
  });
});

describe("Write", () => {
  it("creates new files and directories", async () => {
    const out = await run("Write", { file_path: "nested/dir/new.txt", content: "hello" });
    expect(out.isError).toBe(false);
    expect((await fsp.readFile(path.join(tmp, "nested/dir/new.txt"), "utf-8")).toString()).toMatch(/hello/);
  });
  it("refuses to overwrite unread files", async () => {
    await fsp.writeFile(path.join(tmp, "x.txt"), "original", "utf-8");
    const out = await run("Write", { file_path: "x.txt", content: "replaced" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("unread file");
    expect(await fsp.readFile(path.join(tmp, "x.txt"), "utf-8")).toBe("original");
  });
  it("allows overwrite after a fresh Read", async () => {
    await fsp.writeFile(path.join(tmp, "y.txt"), "one", "utf-8");
    await run("Read", { file_path: "y.txt" });
    const out = await run("Write", { file_path: "y.txt", content: "two" });
    expect(out.isError).toBe(false);
    expect(await fsp.readFile(path.join(tmp, "y.txt"), "utf-8")).toBe("two");
  });
});

describe("Edit", () => {
  it("requires a prior Read", async () => {
    await fsp.writeFile(path.join(tmp, "e.txt"), "alpha", "utf-8");
    const out = await run("Edit", { file_path: "e.txt", old_string: "alpha", new_string: "beta" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not been Read");
  });
  it("replaces once and preserves CRLF", async () => {
    await fsp.writeFile(path.join(tmp, "c.txt"), "a\r\nb\r\nc\r\n", "utf-8");
    await run("Read", { file_path: "c.txt" });
    const out = await run("Edit", { file_path: "c.txt", old_string: "b", new_string: "B" });
    expect(out.isError).toBe(false);
    const after = await fsp.readFile(path.join(tmp, "c.txt"), "utf-8");
    expect(after).toBe("a\r\nB\r\nc\r\n");
  });
  it("rejects 0-occurrence and multi-occurrence (no replace_all) edits", async () => {
    await fsp.writeFile(path.join(tmp, "m.txt"), "same same", "utf-8");
    await run("Read", { file_path: "m.txt" });
    const zero = await run("Edit", { file_path: "m.txt", old_string: "missing", new_string: "z" });
    expect(zero.isError).toBe(true);
    const many = await run("Edit", { file_path: "m.txt", old_string: "same", new_string: "z" });
    expect(many.isError).toBe(true);
    expect(many.text).toContain("2 occurrences");
    const all = await run("Edit", { file_path: "m.txt", old_string: "same", new_string: "z", replace_all: true });
    expect(all.isError).toBe(false);
    expect(await fsp.readFile(path.join(tmp, "m.txt"), "utf-8")).toBe("z z");
  });
});

describe("Glob", () => {
  it("returns matching files, sorted newest-first, node_modules excluded", async () => {
    await fsp.mkdir(path.join(tmp, "src"), { recursive: true });
    await fsp.mkdir(path.join(tmp, "node_modules"), { recursive: true });
    await fsp.writeFile(path.join(tmp, "src", "a.ts"), "1\n", "utf-8");
    await fsp.writeFile(path.join(tmp, "src", "b.ts"), "2\n", "utf-8");
    await fsp.writeFile(path.join(tmp, "node_modules", "d.ts"), "3\n", "utf-8");
    const out = await run("Glob", { pattern: "**/*.ts" });
    // fast-glob normalizes to forward slashes regardless of platform
    expect(out.text).toContain("src/a.ts");
    expect(out.text).toContain("src/b.ts");
    expect(out.text).not.toContain("node_modules");
  });
  it("returns no-match text without error", async () => {
    const out = await run("Glob", { pattern: "**/zzz-none.zzz" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Nothing matches the pattern");
  });
  it("lists folders too, so a folder of folders never looks empty", async () => {
    // The 2026-11-08 case: the top level held only folders, Glob "*" said "no matching files", and
    // the model, told to clear the folder, deleted nothing.
    await fsp.mkdir(path.join(tmp, "shopkart", "backend"), { recursive: true });
    await fsp.writeFile(path.join(tmp, "shopkart", "backend", "server.js"), "x", "utf-8");
    await fsp.mkdir(path.join(tmp, "thevel-check"), { recursive: true });
    const out = await run("Glob", { pattern: "*" });
    expect(out.text).toContain("shopkart/");
    expect(out.text).toContain("thevel-check/");
    expect(out.text).not.toContain("Nothing matches");
  });
});

describe("Grep", () => {
  beforeEach(async () => {
    await fsp.writeFile(path.join(tmp, "a.js"), "alpha\nbeta\nalpha again\n", "utf-8");
    await fsp.writeFile(path.join(tmp, "b.js"), "beta\n", "utf-8");
  });
  it("content mode returns matches per file", async () => {
    const out = await run("Grep", { pattern: "alpha", output_mode: "content" });
    expect(out.isError).toBe(false);
    expect(out.text.split("\n")).toHaveLength(2);
    expect(out.text).toContain("a.js:1: alpha");
    expect(out.text).toContain("a.js:3: alpha again");
  });
  it("respects glob filters and head_limit", async () => {
    const filtered = await run("Grep", { pattern: "beta", include: "b.js", output_mode: "content" });
    expect(filtered.text).toContain("b.js:1: beta");
    expect(filtered.text).not.toContain("a.js");
    await fsp.writeFile(path.join(tmp, "c.js"), "hit\nhit\n", "utf-8");
    const limited = await run("Grep", { pattern: "hit", head_limit: 1, output_mode: "content" });
    expect(limited.text.split("\n").filter((l: string) => l.includes("c.js"))).toHaveLength(1);
  });
  it("files_with_matches and count modes work", async () => {
    const files = await run("Grep", { pattern: "alpha", output_mode: "files_with_matches" });
    expect(files.text.trim()).toBe("a.js");
    const counts = await run("Grep", { pattern: "beta", output_mode: "count" });
    expect(counts.text).toContain("a.js: 1");
    expect(counts.text).toContain("b.js: 1");
  });
  it("case_insensitive and no matches paths", async () => {
    const ci = await run("Grep", { pattern: "ALPHA", case_insensitive: false, output_mode: "content" });
    expect(ci.text).toContain("No matches");
    const on = await run("Grep", { pattern: "ALPHA", case_insensitive: true, output_mode: "content" });
    expect(on.text).toContain("a.js:1");
  });
});

describe("Bash", () => {
  it("captures stdout and reports exit code", async () => {
    const ok = await run("Bash", { command: "echo hello" });
    expect(ok.isError).toBe(false);
    expect(ok.text).toContain("hello");
    const bad = await run("Bash", { command: resolveShell().kind === "cmd" ? "exit /b 3" : "exit 3" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("exit code: 3");
  });
  // Anything else moves to the background at its timeout: see run-control.test.ts.
  it.skipIf(resolveShell().kind === "cmd")("times out and kills the process tree when it only waits", async () => {
    const out = await run("Bash", { command: "sleep 5", timeout: 500 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("timed out after 500 ms");
  });
  it("rejects cwd escapes", async () => {
    const out = await run("Bash", { command: "echo hi", cwd: ".." });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("escapes the workspace root");
  });
});
