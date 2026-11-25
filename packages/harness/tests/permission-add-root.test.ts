import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PermissionEngine } from "../src/permissions/engine.js";

describe("PermissionEngine.addRoot (/add-dir)", () => {
  it("a folder added for the session stops asking for file writes inside it", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "perm-ws-"));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "perm-other-"));
    const engine = new PermissionEngine({ workspaceRoot: work, mode: "acceptEdits", sessionId: "s", loadPersistedRules: false });
    const call = { toolCallId: "c1", toolName: "Write", isReadOnly: false, input: { file_path: path.join(other, "a.txt"), content: "x" } };
    expect(engine.evaluate(call).type).toBe("ask");
    engine.addRoot(other);
    expect(engine.roots).toContain(path.resolve(other));
    expect(engine.evaluate(call).type).toBe("allow");
  });
});
