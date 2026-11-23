/**
 * ACP client guard rails (regression for the file and permission requests an ACP agent sends to THE-VEL).
 * A stand-in agent, written to a temp folder by this test, asks THE-VEL to read and write files and to run
 * a tool. Checked: paths that climb out of the workspace or are absolute outside it are refused for both
 * reads and writes, nothing is written outside, a read-only session refuses every write, an edit session
 * writes inside only, and permission kinds above the session's access level are refused.
 * No network, no real agent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAcpAgent } from "../src/acp.js";

const AGENT = `
import readline from "node:readline";
import fs from "node:fs";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let next = 1000; const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); send({ id, method, params }); });
const record = (o) => fs.appendFileSync(process.env.GUARD_LOG, JSON.stringify(o) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); return; }
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "s1" } });
  if (m.method === "session/prompt") {
    const probes = JSON.parse(process.env.GUARD_PROBES);
    for (const p of probes) {
      const r = await ask(p.method, p.params);
      record({ name: p.name, ok: r.error === undefined, error: r.error?.message ?? null, outcome: r.result?.outcome?.optionId ?? null, content: r.result?.content ?? null });
    }
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  send({ id: m.id, result: {} });
});
`;

interface Probe {
  name: string;
  method: string;
  params: Record<string, unknown>;
}

async function run(access: "read" | "edit", probes: (outside: string) => Probe[]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "acp-guard-"));
  const cwd = path.join(base, "work");
  fs.mkdirSync(cwd);
  const outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "SECRET-OUTSIDE");
  fs.writeFileSync(path.join(cwd, "inside.txt"), "hello inside");
  const script = path.join(base, "agent.mjs");
  fs.writeFileSync(script, AGENT);
  const log = path.join(base, "log.jsonl");
  const result = await runAcpAgent({
    command: { file: process.execPath, args: [script], shell: false },
    cwd,
    task: "go",
    access,
    signal: new AbortController().signal,
    env: { ...process.env, GUARD_LOG: log, GUARD_PROBES: JSON.stringify(probes(outside)) },
  });
  const rows = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; ok: boolean; error: string | null; outcome: string | null; content: string | null });
  return { base, cwd, outside, result, byName: new Map(rows.map((r) => [r.name, r])) };
}

const allow = { optionId: "yes", kind: "allow_once" };
const reject = { optionId: "no", kind: "reject_once" };

describe("ACP client: workspace containment and access levels", () => {
  it("refuses reads and writes that leave the workspace, in an edit session; writes inside still work", async () => {
    const r = await run("edit", (outside) => [
      { name: "read-inside", method: "fs/read_text_file", params: { sessionId: "s1", path: "inside.txt" } },
      { name: "read-dotdot", method: "fs/read_text_file", params: { sessionId: "s1", path: "../outside.txt" } },
      { name: "read-absolute", method: "fs/read_text_file", params: { sessionId: "s1", path: outside } },
      { name: "write-dotdot", method: "fs/write_text_file", params: { sessionId: "s1", path: "../escaped.txt", content: "x" } },
      { name: "write-absolute", method: "fs/write_text_file", params: { sessionId: "s1", path: path.join(path.dirname(outside), "escaped-abs.txt"), content: "x" } },
      { name: "write-inside", method: "fs/write_text_file", params: { sessionId: "s1", path: "new/ok.txt", content: "fine" } },
    ]);
    expect(r.byName.get("read-inside")).toMatchObject({ ok: true, content: "hello inside" });
    for (const n of ["read-dotdot", "read-absolute", "write-dotdot", "write-absolute"]) {
      expect(r.byName.get(n)?.ok, n).toBe(false);
      expect(r.byName.get(n)?.error, n).toContain("Outside the workspace");
    }
    expect(fs.existsSync(path.join(r.base, "escaped.txt"))).toBe(false);
    expect(fs.existsSync(path.join(r.base, "escaped-abs.txt"))).toBe(false);
    expect(fs.readFileSync(r.outside, "utf8")).toBe("SECRET-OUTSIDE");
    expect(r.byName.get("write-inside")?.ok).toBe(true);
    expect(fs.readFileSync(path.join(r.cwd, "new", "ok.txt"), "utf8")).toBe("fine");
    expect(r.result.written).toEqual(["new/ok.txt"]);
  }, 60_000);

  it("a read-only session refuses every write, even inside the workspace, and refuses tool kinds above read", async () => {
    const perm = (kind: string, title: string): Probe => ({ name: "perm-" + kind, method: "session/request_permission", params: { sessionId: "s1", toolCall: { title, kind, rawInput: {} }, options: [allow, reject] } });
    const r = await run("read", () => [
      { name: "write-inside", method: "fs/write_text_file", params: { sessionId: "s1", path: "inside2.txt", content: "x" } },
      perm("read", "read a file"),
      perm("edit", "edit a file"),
      perm("execute", "rm -rf"),
      perm("delete", "delete a file"),
      perm("other", "something else"),
    ]);
    expect(r.byName.get("write-inside")).toMatchObject({ ok: false, error: "This session only allows reading." });
    expect(fs.existsSync(path.join(r.cwd, "inside2.txt"))).toBe(false);
    expect(r.byName.get("perm-read")?.outcome).toBe("yes");
    for (const k of ["edit", "execute", "delete", "other"]) expect(r.byName.get("perm-" + k)?.outcome, k).toBe("no");
    expect(r.result.written).toEqual([]);
  }, 60_000);

  it("an edit session still refuses execute, delete and other kinds", async () => {
    const perm = (kind: string): Probe => ({ name: "perm-" + kind, method: "session/request_permission", params: { sessionId: "s1", toolCall: { title: kind, kind, rawInput: {} }, options: [allow, reject] } });
    const r = await run("edit", () => [perm("edit"), perm("execute"), perm("delete"), perm("other")]);
    expect(r.byName.get("perm-edit")?.outcome).toBe("yes");
    for (const k of ["execute", "delete", "other"]) expect(r.byName.get("perm-" + k)?.outcome, k).toBe("no");
  }, 60_000);
});
