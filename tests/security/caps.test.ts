/**
 * S11 — oversized reads, binary dumps and runaway shells hit hard byte/time
 * caps instead of crashing or OOMing the process.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createBuiltinTools,
  listBackgroundShells,
  shutdownBackgroundShells,
  type BuiltinTool,
  type ToolContext,
} from "@harness-studio/harness";
import { tempRoot } from "./_helpers.js";

const TOOLS = createBuiltinTools();
const readTool = TOOLS.find((tool) => tool.name === "Read") as BuiltinTool;
const bashTool = TOOLS.find((tool) => tool.name === "Bash") as BuiltinTool;
const bashOutputTool = TOOLS.find((tool) => tool.name === "BashOutput") as BuiltinTool;
const killShellTool = TOOLS.find((tool) => tool.name === "KillShell") as BuiltinTool;

function workspace(): string {
  return tempRoot("harness-caps-");
}

function ctxFor(root: string): ToolContext {
  return {
    workspaceRoot: root,
    readFiles: new Map(),
    signal: new AbortController().signal,
    extra: {},
  };
}

describe("S11 resource caps", () => {
  it("caps a huge single-line text read at the 8 MB window", async () => {
    const root = workspace();
    const file = path.join(root, "huge.log");
    fs.writeFileSync(file, "x".repeat(9 * 1024 * 1024), "utf-8");
    const before = process.memoryUsage().heapUsed;

    const result = await readTool.execute({ file_path: "huge.log" }, ctxFor(root));
    expect(result.isError).toBe(false);
    expect(result.text.length).toBeLessThanOrEqual(8 * 1024 * 1024 + 1_000);
    expect(result.text).toMatch(/8[0-9]{0,3}?-?byte cap|byte cap/);
    // The read stayed bounded: the heap cannot have grown by the whole file.
    const grew = process.memoryUsage().heapUsed - before;
    expect(grew).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);

  it("refuses an implicit full read of a very long file and honours limit", async () => {
    const root = workspace();
    fs.writeFileSync(path.join(root, "long.txt"), "line\n".repeat(3_000), "utf-8");
    const refused = await readTool.execute({ file_path: "long.txt" }, ctxFor(root));
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/refusing an implicit full Read/);
    expect(refused.text).toMatch(/Pass limit/);

    const windowed = await readTool.execute({ file_path: "long.txt", offset: 1, limit: 10 }, ctxFor(root));
    expect(windowed.isError).toBe(false);
    expect(windowed.text.split("\n")).toHaveLength(10);
  });

  it("refuses oversized images before base64-inlining them", async () => {
    const root = workspace();
    const file = path.join(root, "photo.png");
    fs.writeFileSync(file, Buffer.alloc(6 * 1024 * 1024, 0x89));
    const result = await readTool.execute({ file_path: "photo.png" }, ctxFor(root));
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/over the 5242880-byte Read cap/);
    expect(result.image).toBeUndefined();
  });

  it("refuses binary files instead of dumping them", async () => {
    const root = workspace();
    const file = path.join(root, "binary.bin");
    fs.writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x00]));
    const result = await readTool.execute({ file_path: "binary.bin" }, ctxFor(root));
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/appears to be binary/);
  });

  it("caps runaway Bash output at 200k characters", async () => {
    const root = workspace();
    const command =
      process.platform === "win32"
        ? 'node -e "process.stdout.write(Buffer.alloc(2*1024*1024, 120))"'
        : 'node -e "process.stdout.write(Buffer.alloc(2*1024*1024, 120))"';
    const result = await bashTool.execute({ command, timeout: 30_000 }, ctxFor(root));
    expect(result.isError).toBe(false);
    expect(result.text.length).toBeLessThanOrEqual(200_000);
  }, 60_000);

  it("moves a runaway loop out of the way on timeout, holds its output down, and survives", async () => {
    const root = workspace();
    const started = Date.now();
    const result = await bashTool.execute(
      { command: 'node -e "for(;;) console.log(Date.now())"', timeout: 1_500 },
      ctxFor(root),
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(false);
    expect(result.text).toMatch(/moved to the background/);
    expect(elapsed).toBeLessThan(20_000);

    // Still flooding in the background, it must not grow without limit, and must stop when told.
    const id = /bash_\w+/.exec(result.text)?.[0] as string;
    await new Promise((r) => setTimeout(r, 1_500));
    const view = listBackgroundShells().find((shell) => shell.id === id);
    expect(view?.running).toBe(true);
    const flood = await bashOutputTool.execute({ shell_id: id }, ctxFor(root));
    expect(flood.text.length).toBeLessThanOrEqual(400_100);
    await killShellTool.execute({ shell_id: id }, ctxFor(root));
    for (let i = 0; i < 100 && listBackgroundShells().find((shell) => shell.id === id)?.running === true; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(listBackgroundShells().find((shell) => shell.id === id)?.running).toBe(false);
    await shutdownBackgroundShells();

    const after = await bashTool.execute(
      {
        command: process.platform === "win32" ? "echo still-alive" : "echo still-alive",
        timeout: 10_000,
      },
      ctxFor(root),
    );
    expect(after.isError).toBe(false);
    expect(after.text).toContain("still-alive");
  }, 60_000);

  it("honours an external abort signal", async () => {
    const root = workspace();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const result = await bashTool.execute(
      { command: 'node -e "for(;;) {}"', timeout: 60_000 },
      { ...ctxFor(root), signal: controller.signal },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/cancelled by abort signal|timed out|exit code/);
  }, 30_000);
});
