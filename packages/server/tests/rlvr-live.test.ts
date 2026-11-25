/**
 * RLVR on the live path (session/rlvr-hook.ts): a routed turn with a stand-in agent appends one trajectory under the DATA dir (never the repo),
 * keyed by the persistent task and attempt ids; GET /api/rlvr/progress is read-only and reports from it.
 * Class: local-mock (stand-in agent); no real app, no training run.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startFlow, type Flow } from "./fixtures/flow-kit.js";
import { readTrajectories, trajectoryFile } from "../src/rlvr/index.js";

const flows: Flow[] = [];
afterEach(async () => {
  for (const f of flows.splice(0)) {
    await f.stop().catch(() => undefined);
    f.cleanup();
  }
});

describe("RLVR wiring", () => {
  it("a routed turn that changed a file writes one trajectory with the task and attempt ids; the progress route reads it without writing", async () => {
    const f = await startFlow({ brain: "down", agents: [{ id: "codex", model: "a-1", tier: "balanced", mode: "write" }] });
    flows.push(f);
    const id = await f.newSession();
    await f.turn(id, "create a file named hello.txt containing the word hello");
    const file = trajectoryFile(f.dataDir);
    const rows = readTrajectories(file);
    expect(rows).toHaveLength(1);
    const t = rows[0]!;
    const task = f.ctx.tasks.list()[0]!;
    expect(t.taskId).toBe(task.taskId);
    expect(task.attempts.map((a) => a.attemptId)).toContain(t.attemptId);
    expect(t.decision.app).toBe("codex");
    expect(t.decision.brain?.confidence).toBeUndefined(); // null on purpose: the brain exposes no real confidence
    expect(t.promptText).toBeUndefined(); // hash only
    expect(t.promptHash).toMatch(/^[0-9a-f]+$/);
    expect(["pass", "unverified", "fail"]).toContain(t.verification.status);
    // never inside the repo
    expect(file.startsWith(f.dataDir)).toBe(true);
    // read-only route
    const before = fs.readFileSync(file);
    const mtime = fs.statSync(file).mtimeMs;
    const r = await f.get<{ source: { trajectories: number } }>("/api/rlvr/progress");
    expect(r.status).toBe(200);
    expect(r.body.source.trajectories).toBe(1);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    expect((await f.get("/api/rlvr/progress?minSample=0")).status).toBe(400);
  }, 60_000);

  it("a second turn appends, the first line is untouched (append-only)", async () => {
    const f = await startFlow({ brain: "down", agents: [{ id: "codex", model: "a-1", tier: "balanced", mode: "write" }] });
    flows.push(f);
    const id = await f.newSession();
    await f.turn(id, "create a file named hello.txt containing the word hello");
    const first = fs.readFileSync(trajectoryFile(f.dataDir), "utf8").split("\n")[0];
    await f.turn(id, "create a file named hello2.txt containing the word hello");
    const lines = fs.readFileSync(trajectoryFile(f.dataDir), "utf8").split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(first);
    expect(path.basename(trajectoryFile(f.dataDir))).toBe("trajectories.jsonl");
  }, 90_000);
});
