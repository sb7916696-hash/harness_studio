/**
 * Security plan F13: the ACP permission default is deny; the routed checker approves edit/move only for paths inside the workspace.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acpPermissionChecker, runAcpAgent } from "../src/acp.js";

const AGENT = `
import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let waiting = null;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { waiting?.(m); return; }
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "s1" } });
  if (m.method === "session/prompt") {
    new Promise((r) => { waiting = r; send({ id: 900, method: "session/request_permission", params: { sessionId: "s1", toolCall: { title: "read", kind: "read", rawInput: {} }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); })
      .then((r) => { process.stderr.write(""); send({ id: m.id, result: { stopReason: "end_turn", picked: r.result?.outcome?.optionId } }); require; });
    return;
  }
  send({ id: m.id, result: {} });
});
`;

describe("F13: ACP permissions", () => {
  it("a run with no checker refuses even a read-kind request", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "acp-perm-"));
    const script = path.join(base, "agent.mjs");
    fs.writeFileSync(script, AGENT.replace("; require;", ";"));
    const seen: string[] = [];
    await runAcpAgent({
      command: { file: process.execPath, args: [script], shell: false },
      cwd: base,
      task: "go",
      access: "full",
      signal: new AbortController().signal,
      env: { ...process.env },
      onProgress: (p) => {
        if (p.kind === "tool") seen.push(p.text);
      },
    });
    expect(seen).toContain("Refused: read");
  }, 60_000);

  it("the routed checker: edit/move only inside the workspace, never secret files; other/execute/delete only at full", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-perm-cwd-"));
    fs.writeFileSync(path.join(cwd, "ok.txt"), "x");
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1");
    const edit = acpPermissionChecker(cwd, "edit");
    const ask = (c: ReturnType<typeof acpPermissionChecker>, kind: string, rawInput: unknown) => c({ title: kind, kind, detail: "", rawInput });
    expect(await ask(edit, "edit", { path: "ok.txt" })).toBe(true);
    expect(await ask(edit, "edit", { file_path: "new/dir/file.txt" })).toBe(true);
    expect(await ask(edit, "edit", { path: "..\\x" })).toBe(false);
    expect(await ask(edit, "edit", { path: "../x" })).toBe(false);
    expect(await ask(edit, "edit", { filePath: path.join(os.tmpdir(), "elsewhere.txt") })).toBe(false);
    expect(await ask(edit, "edit", { path: ".env" })).toBe(false);
    expect(await ask(edit, "edit", { path: "ok.txt", file_path: "../y" })).toBe(false);
    expect(await ask(edit, "edit", {})).toBe(false);
    expect(await ask(edit, "move", "not an object")).toBe(false);
    expect(await ask(edit, "read", {})).toBe(true);
    for (const k of ["other", "execute", "delete"]) expect(await ask(edit, k, { path: "ok.txt" }), k).toBe(false);
    const full = acpPermissionChecker(cwd, "full");
    for (const k of ["other", "execute", "delete"]) expect(await ask(full, k, {}), k).toBe(true);
  });
});
