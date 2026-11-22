/**
 * The run sandbox wired into every transport, with stand-ins only (no real agent, no network beyond
 * loopback): a NEW session per task, harness-owned config / schema files, nothing of the user's
 * touched, and the sandbox gone when the call ends.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { cliTextStream, type Way } from "../src/router/cli-text.js";
import { askOpenCode, openCodeServer, openCodeServerEnv } from "../src/router/opencode-server.js";
import { acpBrainStream, closeAllBrains, useAcpCommand } from "../src/router/acp-brain.js";
import { ptyAgentStream, ptyTiming } from "../src/router/pty-agent.js";
import { createRunSandbox } from "../src/router/run-sandbox.js";
import type { Chunk, RunRequest } from "../src/router/transports.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SBX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-wiring-"));
process.env.HARNESS_SANDBOX_DIR = SBX_ROOT;
const left = () => fs.readdirSync(SBX_ROOT).filter((n) => fs.existsSync(path.join(SBX_ROOT, n, ".thevel-sandbox")));

const REQ: HarnessModelRequest = { model: "m", system: "", tools: [], messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "hi" }] }] };
async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

/** A project folder with the user's own config / state files planted in it. */
function plantUser(): { cwd: string; home: string; snapshot: () => string } {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "user-proj-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "user-home-"));
  const files = [
    [cwd, "opencode.json", '{"mcp":{"mine":{"type":"local","command":["x"]}}}\n'],
    [cwd, ".opencode/opencode.json", '{"model":"mine/model"}\n'],
    [cwd, ".claude/settings.json", '{"permissions":{"allow":["Bash"]}}\n'],
    [home, ".config/opencode/opencode.json", '{"theme":"mine"}\n'],
    [home, ".claude/settings.json", '{"hooks":{}}\n'],
    [home, ".codex/auth.json", '{"tokens":"fake-not-real"}\n'],
    [home, ".cursor/mcp.json", '{"mcpServers":{}}\n'],
    [home, ".gemini/settings.json", '{"mcpServers":{}}\n'],
  ] as const;
  for (const [base, rel, body] of files) {
    fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    fs.writeFileSync(path.join(base, rel), body);
  }
  const snapshot = () => {
    const lines: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else lines.push(p + "|" + crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") + "|" + fs.statSync(p).mtimeMs);
      }
    };
    walk(cwd);
    walk(home);
    return lines.join("\n");
  };
  return { cwd, home, snapshot };
}

afterAll(() => closeAllBrains());

describe("headless CLI call (cliTextStream)", () => {
  const fakeRun = (seen: Array<RunRequest & { env?: Record<string, string> }>, schemaSeen: Array<{ file: string; existed: boolean }> = []) =>
    async function* (req: RunRequest): AsyncGenerator<Chunk> {
      seen.push(req as RunRequest & { env?: Record<string, string> });
      if (req.schema?.file) schemaSeen.push({ file: req.schema.file, existed: fs.existsSync(req.schema.file) });
      yield { type: "text", text: "done" };
      yield { type: "exit", code: 0, stderr: "" };
    };
  const way: Way = { args: ["-p", "{prompt}", "--output-format", "json", "--json-schema", "{schema}"], inline: true, structured: true };

  it("gives each call its own schema file and sandbox env, and removes them afterwards", async () => {
    const user = plantUser();
    const before = user.snapshot();
    const seen: Array<RunRequest & { env?: Record<string, string> }> = [];
    const schemaSeen: Array<{ file: string; existed: boolean }> = [];
    const calls = await Promise.all([1, 2, 3, 4].map(() => collect(cliTextStream("claude-code", null, REQ, user.cwd, new AbortController().signal, fakeRun(seen, schemaSeen), way))));
    expect(calls.every((c) => c.some((e) => e.type === "text-delta"))).toBe(true);
    expect(new Set(schemaSeen.map((s) => s.file)).size).toBe(4); // no fixed name to collide on
    expect(schemaSeen.every((s) => s.existed && s.file.startsWith(SBX_ROOT + path.sep))).toBe(true);
    expect(path.basename(schemaSeen[0]!.file)).not.toBe("thevel-reply-schema.json");
    for (const r of seen) expect(r.env?.TEMP?.startsWith(SBX_ROOT + path.sep)).toBe(true);
    expect(schemaSeen.every((s) => !fs.existsSync(s.file))).toBe(true);
    expect(left()).toEqual([]);
    expect(user.snapshot()).toBe(before);
  });

  it("refuses a command line that would resume the user's session, without running the agent", async () => {
    const seen: RunRequest[] = [];
    const bad: Way = { args: ["-p", "{prompt}", "--continue"], inline: true, structured: false };
    const events = await collect(cliTextStream("claude-code", null, REQ, os.tmpdir(), new AbortController().signal, fakeRun(seen), bad));
    expect(seen).toEqual([]);
    expect(events.find((e) => e.type === "error")).toMatchObject({ error: { detail: expect.stringContaining("--continue") } });
    expect(left()).toEqual([]);
  });

  it("disposes its sandbox when the agent fails", async () => {
    const boom = async function* (): AsyncGenerator<Chunk> {
      throw new Error("agent crashed");
      yield { type: "text", text: "" };
    };
    await expect(collect(cliTextStream("claude-code", null, REQ, os.tmpdir(), new AbortController().signal, boom, way))).rejects.toThrow("agent crashed");
    expect(left()).toEqual([]);
  });
});

describe("OpenCode through its server", () => {
  it("starts OpenCode with a harness-written config file (OPENCODE_CONFIG) inside a sandbox", () => {
    const sb = createRunSandbox({ taskId: "server", agentId: "opencode" });
    const env = openCodeServerEnv(sb);
    expect(env.OPENCODE_CONFIG).toBe(sb.path("opencode.json"));
    expect(fs.readFileSync(env.OPENCODE_CONFIG!, "utf8")).toContain('"share":"disabled"');
    sb.dispose();
  });

  it("creates a NEW session per call, talks only to it, deletes it, and leaves the user's sessions and files alone", async () => {
    const user = plantUser();
    const before = user.snapshot();
    const requests: Array<{ method: string; url: string; body: string }> = [];
    let n = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = (req.url ?? "").split("?")[0]!;
        requests.push({ method: req.method ?? "", url, body: Buffer.concat(chunks).toString() });
        const send = (code: number, body?: unknown) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(body === undefined ? "" : JSON.stringify(body));
        };
        if (url === "/experimental/tool/ids") return send(200, ["bash", "write"]);
        if (url === "/session" && req.method === "POST") return send(200, { id: "ses_new_" + ++n });
        if (url.endsWith("/prompt_async")) return send(204);
        if (url === "/session/status") return send(200, {});
        if (url.endsWith("/message")) return send(200, [{ info: { role: "assistant", id: "m1", modelID: "big-pickle", providerID: "opencode", time: { completed: 1 }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0 } } }, parts: [{ type: "text", text: "hello" }] }]);
        return send(200, {});
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const spy = vi.spyOn(openCodeServer, "url").mockResolvedValue("http://127.0.0.1:" + port);
    try {
      const ask = () => askOpenCode({ modelId: "big-pickle", system: "s", text: "t", directory: user.cwd, structured: false, signal: new AbortController().signal });
      const replies = await Promise.all([ask(), ask()]);
      expect(replies.map((r) => r.text)).toEqual(["hello", "hello"]);
      const creates = requests.filter((r) => r.method === "POST" && r.url === "/session");
      expect(creates).toHaveLength(2); // one new session per call
      expect(creates.every((c) => JSON.parse(c.body).title.startsWith("THE-VEL call opencode-"))).toBe(true);
      // No call listed, read, continued or forked an existing session.
      expect(requests.filter((r) => r.method === "GET" && r.url === "/session")).toEqual([]);
      expect(requests.some((r) => /\/(fork|share|revert)$/.test(r.url))).toBe(false);
      const sessionPaths = new Set(requests.map((r) => /^\/session\/([^/]+)/.exec(r.url)?.[1]).filter((s): s is string => s !== undefined && s !== "status"));
      expect([...sessionPaths].sort()).toEqual(["ses_new_1", "ses_new_2"]);
      expect(requests.filter((r) => r.method === "DELETE").map((r) => r.url).sort()).toEqual(["/session/ses_new_1", "/session/ses_new_2"]);
      expect(left()).toEqual([]);
      expect(user.snapshot()).toBe(before);
    } finally {
      spy.mockRestore();
      server.close();
    }
  }, 30_000);
});

describe("ACP brain", () => {
  it("always opens a new session (never load / resume / list), under a sandbox env, and disposes it on close", async () => {
    const user = plantUser();
    const before = user.snapshot();
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "acp-env-")), "log.jsonl");
    process.env.FAKE_ACP_LOG = log;
    useAcpCommand(async () => ({ file: process.execPath, args: [path.join(here, "fixtures", "fake-acp-env-agent.mjs")], shell: false }));
    const events = await collect(acpBrainStream("chat-A", "opencode", null, REQ, user.cwd, new AbortController().signal));
    expect(events.some((e) => e.type === "text-delta")).toBe(true);
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; env?: { TEMP: string; OPENCODE_CONFIG: string | null } });
    const methods = lines.flatMap((l) => (l.method !== undefined ? [l.method] : []));
    expect(methods).toContain("session/new");
    expect(methods.filter((m) => /load|resume|list|fork/.test(m))).toEqual([]);
    const env = lines.find((l) => l.env)!.env!;
    expect(env.TEMP.startsWith(SBX_ROOT + path.sep)).toBe(true);
    expect(env.OPENCODE_CONFIG?.startsWith(SBX_ROOT + path.sep)).toBe(true);
    expect(left().length).toBeGreaterThan(0); // the live session keeps its sandbox
    await closeAllBrains();
    expect(left()).toEqual([]);
    expect(user.snapshot()).toBe(before);
  }, 30_000);
});

describe("PTY agent", () => {
  it("runs in a sandbox env, refuses resume flags, and removes the sandbox when done", async () => {
    Object.assign(ptyTiming, { readyQuietMs: 300, readyMaxMs: 3_000, answerQuietMs: 500, answerMaxMs: 8_000 });
    const user = plantUser();
    const before = user.snapshot();
    let spawnEnv: Record<string, string> = {};
    const load = async () => ({
      spawn(_file: string, _args: string[], opts: Record<string, unknown>) {
        spawnEnv = opts.env as Record<string, string>;
        let data: (d: string) => void = () => undefined;
        return {
          onData: (cb: (d: string) => void) => {
            data = cb;
            // A real agent shows its input prompt when it is ready; THE-VEL sends nothing before that.
            setTimeout(() => cb("Freebuff ready\n> "), 20);
          },
          onExit: () => undefined,
          write: (d: string) => {
            if (d === "\r") data('working <tool_call>{"name": "Write", "arguments": {"file_path": "a", "content": "b"}}</tool_call>\n');
          },
          kill: () => undefined,
        };
      },
    });
    const events = await collect(ptyAgentStream("freebuff", { file: "freebuff", args: [] }, { ...process.env }, REQ, user.cwd, new AbortController().signal, load));
    expect(events.some((e) => e.type === "tool-call")).toBe(true);
    expect(spawnEnv.TEMP?.startsWith(SBX_ROOT + path.sep)).toBe(true);
    expect(left()).toEqual([]);

    const refused = await collect(ptyAgentStream("freebuff", { file: "freebuff", args: ["--continue"] }, {}, REQ, user.cwd, new AbortController().signal, load));
    expect(refused.find((e) => e.type === "error")).toMatchObject({ error: { detail: expect.stringContaining("--continue") } });
    expect(left()).toEqual([]);
    expect(user.snapshot()).toBe(before);
  }, 60_000);
});
