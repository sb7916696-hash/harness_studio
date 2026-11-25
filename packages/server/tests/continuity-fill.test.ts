/**
 * Continuity payload gaps (docs/engineering/live/product-gaps.md, item 3): `diffs`, `sessionState` and a non-empty `remaining`.
 * Unit: textDiff / snapshotDiffs / diffAgainstBefore / deriveRemaining. Mock-live: a stand-in agent writes a file, hits its limit, and the
 * next agent is given the diff of that file and a remaining list that contains the verification failure.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveRemaining } from "../src/router/fallback.js";
import { diffAgainstBefore, snapshotDiffs, takeSnapshot, textDiff } from "../src/router/snapshot.js";
import { agentTasks, startFlow, type Flow } from "./fixtures/flow-kit.js";

describe("textDiff / snapshotDiffs / diffAgainstBefore", () => {
  it("a single edit is shown as -/+ lines; a new file as added", () => {
    expect(textDiff("a\nb\nc", "a\nB\nc")).toBe("@@ -2,1 +2,1 @@\n-b\n+B");
    expect(textDiff(null, "x\ny")).toContain("+x\n+y");
  });

  it("snapshotDiffs lists added, modified and deleted files with their content, and skips binary files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-cont-"));
    const snaps = fs.mkdtempSync(path.join(os.tmpdir(), "vel-cont-snaps-"));
    const prev = process.env.HARNESS_SNAPSHOT_DIR;
    process.env.HARNESS_SNAPSHOT_DIR = snaps;
    try {
      fs.writeFileSync(path.join(root, "keep.txt"), "one\ntwo\n");
      fs.writeFileSync(path.join(root, "gone.txt"), "bye\n");
      fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
      const snap = takeSnapshot(root);
      fs.writeFileSync(path.join(root, "keep.txt"), "one\nTWO\n");
      fs.rmSync(path.join(root, "gone.txt"));
      fs.writeFileSync(path.join(root, "new.txt"), "fresh\n");
      fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([9, 0, 9]));
      const d = Object.fromEntries(snapshotDiffs(snap).map((x) => [x.path, x.diff]));
      expect(d["keep.txt"]).toContain("-two");
      expect(d["keep.txt"]).toContain("+TWO");
      expect(d["gone.txt"]).toBe("deleted file");
      expect(d["new.txt"]).toContain("+fresh");
      expect(d["bin.dat"]).toContain("content not shown");
    } finally {
      if (prev === undefined) delete process.env.HARNESS_SNAPSHOT_DIR;
      else process.env.HARNESS_SNAPSHOT_DIR = prev;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(snaps, { recursive: true, force: true });
    }
  });

  it("diffAgainstBefore: checkpoint bytes versus the file now (missing blob is said, never invented)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-cont-"));
    try {
      const file = path.join(root, "a.ts");
      fs.writeFileSync(file, "const a = 2;\n");
      expect(diffAgainstBefore("a.ts", file, { sha: "x", read: () => Buffer.from("const a = 1;\n") }).diff).toContain("-const a = 1;");
      expect(diffAgainstBefore("a.ts", file, { absent: true }).diff).toContain("added file");
      expect(diffAgainstBefore("a.ts", file, { sha: "x", read: () => null }).diff).toContain("not available");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("deriveRemaining", () => {
  it("everything is remaining when nothing is done; a sentence whose files all changed, or that a completed item covers, is done", () => {
    expect(deriveRemaining("Create a.ts. Add tests for b.ts.", [], [])).toEqual(["Create a.ts.", "Add tests for b.ts."]);
    expect(deriveRemaining("Create a.ts. Add tests for b.ts.", [], [{ path: "src/a.ts" }])).toEqual(["Add tests for b.ts."]);
    expect(deriveRemaining("Create a.ts. Write the docs.", ["Write the docs"], [])).toEqual(["Create a.ts."]);
    expect(deriveRemaining("Create a.ts.", [], [{ path: "a.ts" }])).toEqual([]);
  });
});

const flows: Flow[] = [];
afterEach(async () => {
  for (const f of flows.splice(0)) {
    await f.stop().catch(() => undefined);
    f.cleanup();
  }
});

describe("live: the taking-over app is given diffs and remaining work", () => {
  it("after the first app wrote hello.txt and hit its limit, the next app's continuation has the diff and a non-empty Remaining", async () => {
    const f = await startFlow({ brain: "down", agents: [
      { id: "codex", model: "a-1", tier: "balanced", mode: "write-then-quota" },
      { id: "gemini-cli", model: "b-1", tier: "balanced", mode: "write" },
    ] });
    flows.push(f);
    const id = await f.newSession();
    await f.turn(id, "create a file named hello.txt containing the word hello. Then write a README that explains it.");
    const second = agentTasks(f).filter((t) => t.tag === "gemini-cli").map((t) => t.task).find((t) => t.includes("## Continuation"));
    expect(second, "the second app was given a continuation").toBeDefined();
    expect(second).toContain("### Diffs");
    expect(second).toContain("+hello");
    const remaining = /### Remaining\n([\s\S]*?)\n\n###/.exec(second!)![1]!;
    expect(remaining).not.toContain("nothing recorded");
    expect(remaining).toContain("README");
    const task = (await f.get<{ tasks: Array<{ taskId: string }> }>("/api/tasks")).body.tasks[0]!;
    const rec = f.ctx.tasks.get(task.taskId)!;
    expect(rec.fallbacks[0]!.continuityHash).toMatch(/^[0-9a-f]{64}$/);
  }, 90_000);
});
