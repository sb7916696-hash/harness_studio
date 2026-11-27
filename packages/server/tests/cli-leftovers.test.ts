/**
 * CLI-side leftovers (docs/engineering/live/cli-leftovers.md).
 * Classes: "unit" = stub servers / fake deps; "local fixture" = real child processes of the fake CLIs (fakes.mjs, fake-wsl.mjs)
 * on loopback ports. No real CLI, no real WSL, no model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_AGENTS, agentEnv } from "../src/agents.js";
import { realExec, realPty, realSession } from "../src/connectors/deps.js";
import { discoverCli, findWslCli, parseWslSpec, ProfileStore, realDeps, runPlan, validateUserCommand, wslStatus, type ConnectorDeps, type Target, type WayResult } from "../src/connectors/index.js";
import { buildCandidates } from "../src/inventory/candidates.js";
import { Connections } from "../src/router/connect.js";
import { HttpServerPool, closeHttpServers, connectorHttpStream } from "../src/router/connector-streams.js";
import { realProfileFs, waysFromPlan } from "../src/router/connector-bridge.js";
import { openCodeServerEnv } from "../src/router/opencode-server.js";
import type { Runner } from "../src/router/transports.js";
import { fake } from "./fixtures/connectors/testbed.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_WSL: Target = { command: process.execPath, baseArgs: [path.join(here, "fixtures/connectors/fake-wsl.mjs")] };
// Programs get a filtered environment (security plan F10): the fake wsl's own switches are handed over explicitly.
const win = (): ConnectorDeps => {
  const d = realDeps();
  const withFake = <T extends { env?: Record<string, string> }>(o: T): T => ({ ...o, env: { ...(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("FAKE_WSL_"))) as Record<string, string>), ...o.env } });
  return { ...d, platform: "win32", exec: (c, a, o) => d.exec(c, a, withFake(o)), session: (c, a, o) => d.session(c, a, withFake(o ?? {})) };
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cli-left-"));
const ok = (text: string): WayResult => ({ outcome: "ok", text, ms: 1, detail: "", approvalArgs: [] });

afterEach(() => {
  delete process.env["FAKE_WSL_MODE"];
  delete process.env["FAKE_WSL_LOG"];
});

describe("1. local server reuse (HttpServerPool)", () => {
  const handle = (log: string[], name: string) => ({ root: "http://x/" + name, model: "m", session: { exited: () => false } as never, stop: async () => void log.push("stop " + name) });

  it("unit: one start serves many calls; concurrent first calls share one start", async () => {
    const log: string[] = [];
    const pool = new HttpServerPool({ idleMs: 10_000 });
    const start = async () => {
      log.push("start");
      await new Promise((r) => setTimeout(r, 20));
      return { server: handle(log, "a") };
    };
    const use = async () => ok("x");
    const rs = await Promise.all([pool.withServer("k", start, use), pool.withServer("k", start, use)]);
    expect(rs.map((r) => r.reused).sort()).toEqual([false, true]);
    expect((await pool.withServer("k", start, use)).reused).toBe(true);
    expect(log).toEqual(["start"]);
    await pool.closeAll();
    expect(log).toEqual(["start", "stop a"]);
    expect(pool.size).toBe(0);
  });

  it("unit: an idle server is ended after the idle time", async () => {
    const log: string[] = [];
    const pool = new HttpServerPool({ idleMs: 60 });
    await pool.withServer("k", async () => ({ server: handle(log, "a") }), async () => ok("x"));
    expect(pool.size).toBe(1);
    await new Promise((r) => setTimeout(r, 250));
    expect(log).toEqual(["stop a"]);
    expect(pool.size).toBe(0);
  });

  it("unit: a failed call ends the server; a failed start is not kept; a dead server is replaced", async () => {
    const log: string[] = [];
    const pool = new HttpServerPool({ idleMs: 10_000 });
    const r1 = await pool.withServer("k", async () => ({ server: handle(log, "a") }), async () => ({ ...ok(""), outcome: "failed" as const }));
    expect(r1.outcome).toBe("failed");
    expect(log).toEqual(["stop a"]);
    expect(pool.size).toBe(0);
    const r2 = await pool.withServer("k", async () => ({ fail: { ...ok(""), outcome: "timeout" as const } }), async () => ok("never"));
    expect(r2.outcome).toBe("timeout");
    expect(pool.size).toBe(0);
    let dead = false;
    const mk = (n: string) => async () => ({ server: { ...handle(log, n), session: { exited: () => dead } as never } });
    await pool.withServer("k", mk("b"), async () => ok("x"));
    dead = true;
    const r3 = await pool.withServer("k", mk("c"), async () => ok("x"));
    expect(r3.reused).toBe(false);
    expect(log).toContain("stop b");
    await pool.closeAll();
  });

  it("unit: more servers than the limit ends the longest idle one", async () => {
    const log: string[] = [];
    const pool = new HttpServerPool({ idleMs: 10_000, maxServers: 2 });
    for (const k of ["1", "2", "3"]) {
      await pool.withServer(k, async () => ({ server: handle(log, k) }), async () => ok("x"));
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(log).toEqual(["stop 1"]);
    expect(pool.size).toBe(2);
    await pool.closeAll();
  });

  it("local fixture: the real fake server CLI is started once for two stream calls and no process is left after close", { timeout: 60_000 }, async () => {
    const base = realDeps();
    const sessions: Array<ReturnType<typeof realSession>> = [];
    const deps: ConnectorDeps = { ...base, session: (c, a, o) => { const s = realSession(c, a, o); sessions.push(s); return s; } };
    const d = await discoverCli(fake("http-serve"), deps, null, { pty: "never", timeoutMs: 8000 });
    const way = waysFromPlan(d.plan, d.evidence.target.resolved, [], d.evidence.target).find((w) => w.transport === "LOCAL-HTTP");
    expect(way?.connector).toBeDefined();
    const startedBefore = sessions.length;
    const req = { model: "m", system: "", tools: [], messages: [{ id: "1", role: "user" as const, blocks: [{ kind: "text" as const, text: "say hi" }] }] };
    const run = async () => {
      const ev: string[] = [];
      for await (const e of connectorHttpStream("fake", way as never, req as never, os.tmpdir(), new AbortController().signal, { deps, timeoutMs: 20_000 })) ev.push(e.type);
      return ev;
    };
    const e1 = await run();
    const e2 = await run();
    expect(e1).toContain("text-delta");
    expect(e2).toContain("text-delta");
    expect(sessions.length - startedBefore).toBe(1);
    expect(sessions[startedBefore]!.exited()).toBe(false);
    await closeHttpServers();
    expect(sessions[startedBefore]!.exited()).toBe(true);
    // reuse can be switched off: the server then ends with the call
    for await (const e of connectorHttpStream("fake", way as never, req as never, os.tmpdir(), new AbortController().signal, { deps, timeoutMs: 20_000, reuse: false })) void e;
    expect(sessions.length - startedBefore).toBe(2);
    expect(sessions[startedBefore + 1]!.exited()).toBe(true);
  });
});

describe("2. WSL-only CLIs (local fixture: a fake wsl executable; NOT a real WSL)", () => {
  it("lists distros from UTF-16LE output and skips Docker's helper distro", async () => {
    const st = await wslStatus(win(), { wsl: FAKE_WSL });
    expect(st).toMatchObject({ state: "ok", distros: ["Ubuntu", "Debian"] });
  });

  it("wsl missing: an honest 'wsl not installed' state, nothing run", async () => {
    const st = await wslStatus(win(), { wsl: { command: "definitely-no-wsl-here.exe" } });
    expect(st.state).toBe("not-installed");
    expect(st.reason).toMatch(/wsl not installed/);
    const f = await findWslCli({ distro: null, command: "mytool" }, win(), { wsl: { command: "definitely-no-wsl-here.exe" } });
    expect(f).toMatchObject({ found: false, state: "not-installed" });
  });

  it("no distro installed / component not enabled / not Windows", async () => {
    process.env["FAKE_WSL_MODE"] = "nodistro";
    expect((await wslStatus(win(), { wsl: FAKE_WSL })).state).toBe("no-distros");
    process.env["FAKE_WSL_MODE"] = "notenabled";
    expect((await wslStatus(win(), { wsl: FAKE_WSL })).state).toBe("not-installed");
    expect((await wslStatus({ ...realDeps(), platform: "linux" }, { wsl: FAKE_WSL })).state).toBe("not-applicable");
  });

  it("finds a program with `which` in each distro in turn; refuses names a shell would read", async () => {
    const log = path.join(tmp(), "wsl.log");
    process.env["FAKE_WSL_LOG"] = log;
    const f = await findWslCli({ distro: null, command: "mytool" }, win(), { wsl: FAKE_WSL });
    expect(f).toMatchObject({ found: true, distro: "Debian", linuxPath: "/home/u/.local/bin/mytool" });
    const calls = fs.readFileSync(log, "utf8");
    expect(calls).toContain("-d Ubuntu --exec which mytool");
    expect(calls).toContain("-d Debian --exec which mytool");
    expect(await findWslCli({ distro: "Ubuntu", command: "mytool" }, win(), { wsl: FAKE_WSL })).toMatchObject({ found: false, state: "not-in-wsl" });
    expect(await findWslCli({ distro: "Nope", command: "mytool" }, win(), { wsl: FAKE_WSL })).toMatchObject({ found: false, reason: expect.stringMatching(/no WSL distro named 'Nope'/) });
    const bad = await findWslCli({ distro: null, command: "x; rm -rf /" }, win(), { wsl: FAKE_WSL });
    expect(bad).toMatchObject({ found: false });
    expect(fs.readFileSync(log, "utf8")).not.toContain("rm -rf");
  });

  it("the found program is probed read-only through the wrapper and answers through the real headless runner", { timeout: 60_000 }, async () => {
    const f = await findWslCli({ distro: null, command: "mytool" }, win(), { wsl: FAKE_WSL });
    if (!f.found) throw new Error("not found");
    const d = await discoverCli(f.target, realDeps(), null, { pty: "never", timeoutMs: 8000 });
    expect(d.evidence.version).toBe("4.5.6");
    expect(d.profile.key).toBe("wsl-debian-mytool");
    const run = await runPlan(d.evidence.target, d.plan, { prompt: "hello there", timeoutMs: 15_000 }, realDeps(), d.profile);
    expect(run.outcome).toBe("ok");
    expect(run.text).toContain("WSL-ANSWER: hello there");
  });

  it("addCommand('wsl:mytool') connects through the wrapper with its own profile; the launch line carries -d/--exec", { timeout: 60_000 }, async () => {
    const dir = tmp();
    const seen: string[][] = [];
    const run: Runner = async function* ({ way }) {
      seen.push(way?.args ?? []);
      yield { type: "text", text: '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>' };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const conns = new Connections(null, { run, help: async () => "", locate: async () => process.execPath, unknownCli: { target: () => null, deps: win(), wsl: FAKE_WSL, profiles: new ProfileStore(dir, realProfileFs), timeoutMs: 8000 } });
    const c = await conns.addCommand("wsl:mytool");
    expect(c.agentId).toBe("auto-wsl-debian-mytool");
    expect(c.state).toBe("connected");
    expect(c.transport).toBe("CLI-HEADLESS");
    expect(seen[0]!.join(" ")).toContain("-d Debian --exec /home/u/.local/bin/mytool");
    expect(new ProfileStore(dir, realProfileFs).load("wsl-debian-mytool")?.appVersion).toBe("4.5.6");
    CLI_AGENTS.splice(CLI_AGENTS.findIndex((x) => x.id === c.agentId), 1);
  });

  it("addCommand states: wsl not installed, no distro, not in WSL", async () => {
    const mk = (wsl: Target) => new Connections(null, { help: async () => "", unknownCli: { target: () => null, deps: win(), wsl, timeoutMs: 8000 } });
    const none = await mk({ command: "definitely-no-wsl-here.exe" }).addCommand("wsl:mytool");
    expect(none).toMatchObject({ state: "no way found" });
    expect(none.note).toMatch(/wsl not installed/);
    process.env["FAKE_WSL_MODE"] = "nodistro";
    expect((await mk(FAKE_WSL).addCommand("wsl:mytool")).note).toMatch(/no Linux distribution/);
    delete process.env["FAKE_WSL_MODE"];
    expect((await mk(FAKE_WSL).addCommand("wsl:Ubuntu:mytool")).note).toMatch(/not found in the WSL distro Ubuntu/);
  });

  it("spec parsing", () => {
    expect(parseWslSpec("wsl:mytool")).toEqual({ distro: null, command: "mytool" });
    expect(parseWslSpec("WSL:Ubuntu-22.04:/usr/bin/mytool")).toEqual({ distro: "Ubuntu-22.04", command: "/usr/bin/mytool" });
    expect(parseWslSpec("mytool")).toBeNull();
  });
});

describe("3. the CLI version is recorded and a change re-probes", () => {
  it("local fixture: version stored in the profile; an upgrade is noticed, said in the explanation, and the new version stored", { timeout: 60_000 }, async () => {
    let version = "1.0.0";
    const base = realDeps();
    const deps: ConnectorDeps = { ...base, exec: async (c, a, o) => (a.includes("--version") ? { stdout: "tool " + version + "\n", stderr: "", code: 0, timedOut: false, ms: 1 } : base.exec(c, a, o)) };
    const dir = tmp();
    const store = new ProfileStore(dir, realProfileFs);
    const run: Runner = async function* () {
      yield { type: "text", text: '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>' };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const id = "auto-node";
    const mk = () => new Connections(null, { run, help: async () => "", locate: async () => process.execPath, unknownCli: { target: () => fake("headless-text"), deps, profiles: store, timeoutMs: 8000 } });
    const first = await mk().addCommand(process.execPath);
    expect(first.explain?.join(" ")).not.toMatch(/probed again/);
    expect(store.load("node")?.appVersion).toBe("1.0.0");
    const same = await mk().addCommand(process.execPath, { force: true });
    expect(same.explain?.join(" ")).not.toMatch(/probed again/);
    version = "2.0.0";
    const up = await mk().addCommand(process.execPath, { force: true });
    expect(up.explain?.[0]).toBe("probed again: app upgraded 1.0.0 -> 2.0.0");
    expect(store.load("node")?.appVersion).toBe("2.0.0");
    CLI_AGENTS.splice(CLI_AGENTS.findIndex((x) => x.id === id), 1);
  });

  it("a stored profile that never learned the version records it when it becomes readable", async () => {
    let version: string | null = null;
    const base = realDeps();
    const deps: ConnectorDeps = { ...base, exec: async (c, a, o) => (a.includes("--version") ? { stdout: version === null ? "" : "tool " + version, stderr: "", code: 0, timedOut: false, ms: 1 } : base.exec(c, a, o)) };
    const first = await discoverCli(fake("headless-text"), deps, null, { pty: "never", timeoutMs: 8000 });
    expect(first.profile.appVersion).toBeNull();
    version = "3.1.0";
    const second = await discoverCli(fake("headless-text"), deps, first.profile, { pty: "never", timeoutMs: 8000 });
    expect(second.staleReason).toBeNull();
    expect(second.profile.appVersion).toBe("3.1.0");
    const third = await discoverCli(fake("headless-text"), deps, second.profile, { pty: "never", timeoutMs: 8000 });
    version = "3.2.0";
    const fourth = await discoverCli(fake("headless-text"), deps, third.profile, { pty: "never", timeoutMs: 8000 });
    expect(fourth.staleReason).toBe("app upgraded 3.1.0 -> 3.2.0");
  });
});

describe("4. no program the connector layer starts opens a browser or a window", () => {
  const noop = process.platform === "win32" ? "C:/Windows/System32/cmd.exe /d /c rem %s" : "true";
  const printEnv = ["-e", "process.stdout.write(String(process.env.BROWSER))"];

  it("exec: BROWSER is a no-op; a caller's own BROWSER is kept", async () => {
    expect((await realExec(process.execPath, printEnv, { timeoutMs: 10_000 })).stdout).toBe(noop);
    expect((await realExec(process.execPath, printEnv, { timeoutMs: 10_000, env: { BROWSER: "mine" } })).stdout).toBe("mine");
  });

  it("session: BROWSER is a no-op", async () => {
    const s = realSession(process.execPath, ["-e", "console.log('B=' + process.env.BROWSER)"]);
    const line = await s!.waitFor((l) => l.startsWith("B="), 10_000);
    expect(line).toBe("B=" + noop);
    await s!.kill();
  });

  it("pty: BROWSER is a no-op (skipped when node-pty is unavailable here)", async () => {
    const p = await realPty(process.execPath, ["-e", "console.log('B=' + process.env.BROWSER)"]);
    if (p === null) return;
    let out = "";
    p.onData((d) => (out += d));
    await new Promise((r) => { p.onExit(() => r(null)); setTimeout(r, 8000); });
    expect(out.replace(/\r/g, "")).toContain("B=" + noop);
    p.kill();
  });

  it("the router's own agent environments (headless, PTY, MCP, OpenCode server) carry the same no-op", () => {
    expect(agentEnv("whatever")["BROWSER"]).toBe(noop);
    expect(openCodeServerEnv({ env: () => ({}) } as never)["BROWSER"]).toBe(noop);
  });

  it("source guard: no start / open / explorer / xdg-open / ShellExecute call in the connector layer, the router (outside desktop/) or inventory", () => {
    const root = path.join(here, "../src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== "desktop") walk(p); } else if (e.name.endsWith(".ts")) files.push(p);
      }
    };
    for (const d of ["connectors", "router", "inventory"]) walk(path.join(root, d));
    files.push(path.join(root, "agents.ts"));
    const bad = /(?:\/c["',\s]+start\b|["']start["']\s*,|\bxdg-open\b|\bexplorer(?:\.exe)?["'\s,]|\brundll32\b|\bopenExternal\b|\bShellExecute|\bStart-Process\b|["']open["']\s*,\s*\[)/;
    const hits = files.filter((f) => bad.test(fs.readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""))).map((f) => path.relative(root, f));
    expect(hits).toEqual([]);
  });
});

describe("5. user-added commands: validation and candidates", () => {
  const deps = realDeps();
  const exe = process.execPath;
  it("accepts a bare name on PATH, a full path to a file, and wsl specs", () => {
    expect(validateUserCommand("node", deps)).toMatchObject({ ok: true, kind: "name" });
    expect(validateUserCommand("  " + exe + "  ", deps)).toMatchObject({ ok: true, kind: "path", command: exe });
    expect(validateUserCommand("wsl:Ubuntu:mytool", deps)).toMatchObject({ ok: true, kind: "wsl" });
  });
  it.each([
    ["", /empty/],
    ["node --version", /has a space/],
    ["node & calc", /shell characters/],
    ['"node"', /quotes/],
    ["$(whoami)", /shell characters/],
    [".\\tool", /relative path/],
    ["bin/tool", /relative path/],
    ["C:tool", /relative path/],
    ["no-such-program-xyz", /not found on PATH/],
    [path.join(os.tmpdir(), "no-such-file-xyz.exe"), /no file at/],
    [os.tmpdir(), /no file at/],
    ["C:\\a\\..\\b.exe", /\.\./],
    ["wsl:x;y", /plain program name/],
    ["wsl:bad distro:tool", /distro name/],
    ["x".repeat(300), /longer than 260/],
  ])("refuses %j with a clear reason", (input, why) => {
    const v = validateUserCommand(input, deps);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toMatch(why);
  });
  it("addCommand throws the reason (the route answers 400 with it) and starts nothing", async () => {
    await expect(new Connections(null, {}).addCommand("node --version")).rejects.toThrow(/has a space/);
  });

  it("candidates list a user-added CLI from its connection, never routable (its model is unknown)", async () => {
    const report = { apps: [], runtimes: [], models: [] } as never;
    const c = await buildCandidates(report, { installed: async () => [], resting: () => [], windowState: () => undefined, poolAgents: () => [], poolModels: () => [], userAdded: () => [{ id: "auto-x", name: "x (added by you)", state: "connected", transport: "CLI-HEADLESS" }, { id: "auto-y", name: "y", state: "needs sign-in", transport: null }] });
    expect(c.find((x) => x.app === "auto-x")).toMatchObject({ state: "no_models", via: "cli_headless", tier: null, routable: false });
    expect(c.find((x) => x.app === "auto-y")).toMatchObject({ state: "needs_login", routable: false });
  });
});
