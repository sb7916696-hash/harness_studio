/** Every file changed in one turn is in that turn's saved checkpoint (seen live: only the first one was). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TurnCheckpointer } from "../src/sessions/checkpoints.js";
import { SessionStore } from "../src/sessions/sqlite-store.js";

describe("turn checkpoints", () => {
  it("keeps every file of a turn, also across a second checkpointer, with the first bytes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-ckpt-"));
    const store = new SessionStore(path.join(root, "h.db"));
    const sessionId = "ses_ckpt";
    store.createSession({ id: sessionId, workspace: root, title: "t" } as never);
    const make = () => new TurnCheckpointer({ store, sessionId, workspaceRoot: root });
    fs.writeFileSync(path.join(root, "a.txt"), "original a");

    const first = make();
    first.snapshotCall(1, "a.txt");
    first.snapshotCall(1, "b.txt");
    first.snapshotCall(1, "c.txt");
    const saved = () => first.listTurnCheckpoints().find((m) => m.ckptId === "t1")!.files.map((f) => path.basename(f.path)).sort();
    expect(saved()).toEqual(["a.txt", "b.txt", "c.txt"]);

    const original = first.listTurnCheckpoints()[0]!.files.find((f) => f.path.endsWith("a.txt"))!.sha256;
    fs.writeFileSync(path.join(root, "a.txt"), "changed a");
    const second = make();
    second.snapshotCall(1, "a.txt");
    second.snapshotCall(1, "d.txt");
    expect(saved()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
    expect(first.listTurnCheckpoints()[0]!.files.find((f) => f.path.endsWith("a.txt"))!.sha256).toBe(original);
    store.close?.();
  });
});
