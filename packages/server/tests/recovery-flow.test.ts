/**
 * RECOVERY (deliverable 22): the server is stopped and started again IN-PROCESS over the same dataDir/userHome
 * (vi.resetModules gives the new instance fresh module-level caches, like a new process), and the tests prove what
 * survives and that nothing crash-loops on a damaged file. A crash is simulated by copying a consistent image of the
 * database while a run is in flight (SQLite online backup) and starting a server on the copy.
 *
 * Stand-ins only for the CLI agent (tests/fixtures/fake-headless-agent.mjs). See docs/engineering/TESTING_FLOW.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connections } from "../src/router/connect.js";
import { ModelPool } from "../src/model-pool.js";
import { OutcomeLedger } from "../src/outcomes/index.js";
import { Vault } from "../src/vault/vault.js";
import { KeyringStore } from "../src/vault/keyring.js";
import { loadSnapshot, restoreSnapshot, scanFolder, takeSnapshot } from "../src/router/snapshot.js";
import { startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";
import { lastDecision, replyText, startFlow, type AgentSpec, type Flow, type FlowOptions, type SessionDetail } from "./fixtures/flow-kit.js";

const PROMPT = "create a file named hello.txt containing the word hello";
const reset = () => vi.resetModules();
const flows: Flow[] = [];
const extraRoots: string[] = [];
const gateways: FakeGateway[] = [];
afterEach(async () => {
  for (const f of flows.splice(0)) {
    await f.stop().catch(() => undefined);
    f.cleanup();
  }
  for (const r of extraRoots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  for (const g of gateways.splice(0)) await g.close().catch(() => undefined);
});

const AGENTS = (a: AgentSpec["mode"] = "write", env?: Record<string, string>): AgentSpec[] => [
  { id: "codex", model: "a-1", tier: "balanced", mode: a, ...(env !== undefined ? { env } : {}) },
  { id: "gemini-cli", model: "b-1", tier: "fast", mode: "write" },
];
async function flow(opts: Partial<FlowOptions> & { agents?: AgentSpec[] } = {}): Promise<Flow> {
  const f = await startFlow({ brain: "off", agents: AGENTS(), resetModules: reset, ...opts });
  flows.push(f);
  return f;
}
/** Restart in place: the old app is closed, a new one is built over the same folders. */
async function restart(f: Flow, over: Partial<FlowOptions> = {}): Promise<Flow> {
  flows.splice(flows.indexOf(f), 1);
  const g = await f.restart({ resetModules: reset, ...over });
  flows.push(g);
  return g;
}
const detailOf = async (f: Flow, id: string) => (await f.get<SessionDetail & { interrupted?: boolean; toolCalls: Array<{ state: string; error?: string; tool: string }>; checkpoints: Array<{ ckptId: string; files: number }> }>("/api/sessions/" + id)).body;

/** A consistent copy of a running server's state, as a crash would leave it (the database as of now). */
async function crashImage(f: Flow): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-crash-"));
  extraRoots.push(root);
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  await (f.ctx.store as unknown as { db: { backup(p: string): Promise<unknown> } }).db.backup(path.join(root, "data", "harness.db"));
  fs.cpSync(f.workspace, path.join(root, "workspace"), { recursive: true });
  fs.cpSync(f.userHome, path.join(root, "home"), { recursive: true });
  return root;
}

describe("1. sessions and messages survive a restart", () => {
  it("the same session, messages, tool calls and checkpoints are there after the server is started again", async () => {
    const f = await flow();
    const id = await f.newSession();
    const before = await f.turn(id, PROMPT);
    const g = await restart(f);
    const list = await g.get<{ sessions: Array<{ id: string }> }>("/api/sessions");
    expect(list.body.sessions.map((s) => s.id)).toContain(id);
    const after = await detailOf(g, id);
    expect(after.messages.map((m) => m.role)).toEqual(before.messages.map((m) => m.role));
    expect(JSON.stringify(after.messages)).toBe(JSON.stringify(before.messages));
    expect(after.busy).toBe(false);
    expect(after.interrupted).toBe(false);
    expect(after.toolCalls.every((t) => t.state === "done")).toBe(true);
    expect(after.checkpoints.length).toBeGreaterThan(0);
    // And the session keeps working: a new turn after the restart.
    const again = await g.turn(id, "create a file named hello2.txt containing the word hello");
    expect(replyText(again)).toContain("Done:");
    expect(fs.existsSync(path.join(g.workspace, "hello2.txt"))).toBe(true);
  }, 120_000);
});

describe("2. an interrupted run is marked interrupted, never left 'running', and can be resumed or discarded", () => {
  const SLEEP = 'node -e "setTimeout(()=>{},25000)"';

  async function crashedMidRun(): Promise<{ crashed: Flow; id: string; live: Flow }> {
    // The stand-in asks Harness-Studio to run a long command; while it runs, a copy of the state is taken (the "crash").
    const live = await flow({ agents: AGENTS("inject", { FAKE_AGENT_COMMAND: SLEEP }) });
    const id = await live.newSession();
    expect((await live.post("/api/sessions/" + id + "/messages", { content: PROMPT })).status).toBe(202);
    let running = false;
    for (let i = 0; i < 400 && !running; i++) {
      running = (await detailOf(live, id)).toolCalls.some((t) => t.state === "running");
      if (!running) await new Promise((r) => setTimeout(r, 25));
    }
    expect(running).toBe(true); // the DB itself says a tool call is running
    const image = await crashImage(live);
    await live.post("/api/sessions/" + id + "/abort", {});
    const crashed = await startFlow({ root: image, brain: "off", agents: AGENTS("write"), resetModules: reset });
    flows.push(crashed);
    return { crashed, id, live };
  }

  it("after the crash: busy=false, interrupted=true, no tool call left running, the user's message is kept", async () => {
    const { crashed, id } = await crashedMidRun();
    const d = await detailOf(crashed, id);
    expect(d.busy).toBe(false);
    expect(d.interrupted).toBe(true);
    expect(d.toolCalls.length).toBeGreaterThan(0);
    for (const t of d.toolCalls) expect(["created", "ready", "running"]).not.toContain(t.state);
    expect(d.toolCalls.some((t) => t.state === "failed" && t.error === "server restarted")).toBe(true);
    expect(d.messages[0]).toMatchObject({ role: "user" });
    expect(JSON.stringify(d.messages[0])).toContain(PROMPT);
    // Not 'running' anywhere the UI looks: the list entry does not claim a live run either.
    const row = (await crashed.get<{ sessions: Array<{ id: string; busy?: boolean }> }>("/api/sessions")).body.sessions.find((s) => s.id === id)!;
    expect(row.busy ?? false).toBe(false);
  }, 120_000);

  it("RESUME: sending the request again completes it on the recovered server, and the flag clears", async () => {
    const { crashed, id } = await crashedMidRun();
    expect((await detailOf(crashed, id)).interrupted).toBe(true);
    const done = await crashed.turn(id, PROMPT);
    expect(replyText(done)).toContain("Done:");
    expect(fs.readFileSync(path.join(crashed.workspace, "hello.txt"), "utf8")).toBe("hello\n");
    expect((await detailOf(crashed, id)).interrupted).toBe(false);
    expect(lastDecision(crashed)!.picked).toBe("codex/a-1");
  }, 120_000);

  it("DISCARD: the interrupted session can be deleted; it is gone from the list and from a second restart", async () => {
    const { crashed, id } = await crashedMidRun();
    expect((await crashed.app.inject({ method: "DELETE", url: "/api/sessions/" + id })).statusCode).toBe(200);
    expect((await crashed.get("/api/sessions/" + id)).status).toBe(404);
    const again = await restart(crashed);
    expect((await again.get<{ sessions: Array<{ id: string }> }>("/api/sessions")).body.sessions.map((s) => s.id)).not.toContain(id);
    expect((await again.get("/api/sessions/" + id)).status).toBe(404);
  }, 120_000);
});

describe("3. snapshots and checkpoints restore the workspace after a crash mid-edit", () => {
  it("killed between the snapshot and the diff: a new process finds the snapshot on disk and puts every file back", async () => {
    const f = await flow();
    const before = scanFolder(f.workspace).files;
    const snap = takeSnapshot(f.workspace);
    // The agent edits with its own tools: modifies, deletes, adds. Then the process dies: no diff, no report.
    fs.writeFileSync(path.join(f.workspace, "src", "alpha.ts"), "BROKEN HALF-WRITTEN");
    fs.rmSync(path.join(f.workspace, "AGENTS.md"));
    fs.writeFileSync(path.join(f.workspace, "junk.tmp"), "x");
    fs.mkdirSync(path.join(f.workspace, "newdir"));
    fs.writeFileSync(path.join(f.workspace, "newdir", "a.txt"), "x");
    await f.stop();
    flows.splice(flows.indexOf(f), 1);
    // "A new process": fresh modules, only the folder on disk to go by.
    vi.resetModules();
    const fresh = await import("../src/router/snapshot.js");
    const folder = fs.readdirSync(f.snapshotsDir).map((d) => path.join(f.snapshotsDir, d))[0]!;
    const dirs = fs.readdirSync(folder).map((d) => path.join(folder, d));
    expect(dirs.length).toBe(1);
    const loaded = fresh.loadSnapshot(dirs[0]!);
    expect(loaded.id).toBe(snap.id);
    expect(fresh.diffSnapshot(loaded)).toMatchObject({ modified: ["src/alpha.ts"], removed: ["AGENTS.md"], added: expect.arrayContaining(["junk.tmp", "newdir/a.txt"]) });
    fresh.restoreSnapshot(loaded);
    expect(fresh.scanFolder(f.workspace).files).toEqual(before);
    expect(fresh.diffSnapshot(loaded)).toEqual({ added: [], removed: [], modified: [] });
    f.cleanup();
  }, 60_000);

  it("killed while the snapshot itself was being written: the half copy has no manifest and is not trusted; a new snapshot is fine", async () => {
    const f = await flow();
    const half = path.join(f.snapshotsDir, "half-copy-0000", "2026-01-01T00-00-00-000Z-dead00");
    fs.mkdirSync(path.join(half, "files", "src"), { recursive: true });
    fs.writeFileSync(path.join(half, "files", "src", "alpha.ts"), "partial");
    expect(() => loadSnapshot(half)).toThrow(); // no manifest.json: refused, not half-restored
    const snap = takeSnapshot(f.workspace);
    expect(Object.keys(snap.files)).toContain("src/alpha.ts");
    expect(fs.existsSync(path.join(snap.dir, "manifest.json"))).toBe(true);
    // The manifest is written LAST, so a manifest means a complete copy.
    expect(restoreSnapshot(snap)).toEqual({ added: [], removed: [], modified: [] });
  }, 60_000);

  it("the turn's checkpoint is in the database: after a restart, revert puts the file bytes back", async () => {
    const f = await flow({ agents: AGENTS("write", { FAKE_AGENT_FILE: "src/alpha.ts", FAKE_AGENT_CONTENT: "export const alpha = 0;\n" }) });
    const target = path.join(f.workspace, "src", "alpha.ts");
    const original = fs.readFileSync(target, "utf8");
    const id = await f.newSession();
    await f.turn(id, "rewrite src/alpha.ts so that alpha is a constant");
    expect(fs.readFileSync(target, "utf8")).toBe("export const alpha = 0;\n");
    const g = await restart(f);
    const detail = await detailOf(g, id);
    expect(detail.checkpoints.length).toBeGreaterThan(0);
    const reverted = await g.post<{ restored: string[] }>("/api/sessions/" + id + "/revert", { checkpointId: detail.checkpoints[0]!.ckptId });
    expect(reverted.status).toBe(200);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  }, 120_000);
});

describe("4. the router's state persists; a torn last line or file is skipped, not fatal", () => {
  it("the outcome ledger persists across a restart, and a torn last line is skipped", async () => {
    const f = await flow();
    const post = (result: "pass" | "fail") => f.post("/api/outcomes", { app: "codex", model: "a-1", via: "headless", intent: "fix", level: "easy", result, ...(result === "fail" ? { errorClass: "exit" } : {}) });
    expect((await post("pass")).status).toBe(201);
    expect((await post("fail")).status).toBe(201);
    const file = path.join(f.dataDir, "outcomes", "outcomes.jsonl");
    await f.stop();
    flows.splice(flows.indexOf(f), 1);
    fs.appendFileSync(file, '{"id":"torn","app":"cod'); // the process died in the middle of a write
    const g = await startFlow({ root: f.root, brain: "off", agents: AGENTS(), resetModules: reset });
    flows.push(g);
    const list = (await g.get<{ total: number; outcomes: Array<{ result: string }> }>("/api/outcomes")).body;
    expect(list.total).toBe(2);
    expect(list.outcomes.map((o) => o.result).sort()).toEqual(["fail", "pass"]);
    expect((await g.get<{ reliability: Array<{ passes: number; fails: number }> }>("/api/reliability?app=codex")).body.reliability.reduce((a, r) => a + r.passes + r.fails, 0)).toBe(2);
    // A record written AFTER the torn line must not be glued onto it and lost.
    expect((await g.post("/api/outcomes", { app: "codex", model: "a-1", via: "headless", intent: "fix", level: "easy", result: "pass" })).status).toBe(201);
    const h = await restart(g);
    expect((await h.get<{ total: number }>("/api/outcomes")).body.total).toBe(3);
    // The file itself again has only whole lines.
    for (const line of fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "")) {
      if (line.includes('"torn"')) continue;
      expect(() => JSON.parse(line)).not.toThrow();
    }
  }, 120_000);

  it("the model pool (models, a daily window) persists; a torn model-pool.json is rebuilt from the agents' lists", async () => {
    const f = await flow();
    expect((await f.put("/api/router/pool/window", { agentId: "codex", minutes: 90 })).status).toBe(200);
    const poolFile = path.join(f.userHome, ".harness", "model-pool.json");
    const saved = JSON.parse(fs.readFileSync(poolFile, "utf8")) as { agents: Record<string, { window?: { minutes: number } }>; models: Record<string, unknown> };
    expect(saved.agents.codex?.window?.minutes).toBe(90);
    expect(Object.keys(saved.models)).toContain("codex/a-1");
    // Pure load (no refresh): the window and the model come back.
    const pure = new ModelPool(poolFile, {});
    expect(pure.view().agents.find((a) => a.agentId === "codex")?.window?.minutes).toBe(90);
    expect(pure.view().models.map((m) => m.key)).toContain("codex/a-1");
    const g = await restart(f);
    expect((await g.get<{ agents: Array<{ agentId: string; window?: { minutes: number } }> }>("/api/router/pool")).body.agents.find((a) => a.agentId === "codex")?.window?.minutes).toBe(90);
    // Torn: cut the file in half and start again.
    await g.stop();
    flows.splice(flows.indexOf(g), 1);
    fs.writeFileSync(poolFile, fs.readFileSync(poolFile, "utf8").slice(0, 120));
    const h = await startFlow({ root: f.root, brain: "off", agents: AGENTS(), resetModules: reset });
    flows.push(h);
    const pool = await h.get<{ models: Array<{ key: string }> }>("/api/router/pool");
    expect(pool.status).toBe(200);
    expect(pool.body.models.map((m) => m.key)).toContain("codex/a-1"); // rebuilt by the refresh
    const done = await h.turn(await h.newSession(), PROMPT);
    expect(replyText(done)).toContain("Done:");
  }, 120_000);

  it("measured model profiles persist (router-profiles.json); a torn file starts empty instead of crashing", async () => {
    const f = await flow();
    f.ctx.routerSettings.profiles.recordSuccess("codex/a-1", 2000, 200);
    f.ctx.routerSettings.profiles.recordFailure("gemini-cli/b-1");
    await new Promise((r) => setTimeout(r, 1400)); // written at most once a second
    const file = path.join(f.dataDir, "router-profiles.json");
    expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual(expect.arrayContaining(["codex/a-1", "gemini-cli/b-1"]));
    const g = await restart(f);
    expect(Object.keys(g.ctx.routerSettings.profiles.snapshot())).toEqual(expect.arrayContaining(["codex/a-1", "gemini-cli/b-1"]));
    expect(g.ctx.routerSettings.profiles.snapshot()["gemini-cli/b-1"]).toMatchObject({ failed: 1, ok: 0 });
    await g.stop();
    flows.splice(flows.indexOf(g), 1);
    fs.writeFileSync(file, '{"codex/a-1":{"live":{"speed":{"val');
    const h = await startFlow({ root: f.root, brain: "off", agents: AGENTS(), resetModules: reset });
    flows.push(h);
    expect(h.ctx.routerSettings.profiles.snapshot()).toEqual({});
    expect(replyText(await h.turn(await h.newSession(), PROMPT))).toContain("Done:");
  }, 120_000);

  it("the connections file: a torn cli-connections.json is ignored; a whole one is read back", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-conn-"));
    extraRoots.push(dir);
    const file = path.join(dir, "cli-connections.json");
    const write = new Connections(file);
    write.set({ agentId: "codex", name: "codex", agentVersion: "1", state: "connected", transport: "CLI-HEADLESS", way: null, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: Date.now() });
    expect(new Connections(file).view().map((c) => c.agentId)).toEqual(["codex"]);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 60));
    expect(new Connections(file).view()).toEqual([]);
  });

  it("the ledger class itself: reload skips a torn line and keeps every whole one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-ledger-"));
    extraRoots.push(dir);
    const l = OutcomeLedger.inDataDir(dir);
    for (let i = 0; i < 3; i++) l.record({ app: "a", model: "m", via: "x", intent: "fix", level: "easy", result: "pass" });
    fs.appendFileSync(path.join(dir, "outcomes", "outcomes.jsonl"), '{"id":"x","app":');
    expect(OutcomeLedger.inDataDir(dir).count()).toBe(3);
  });

  // The user's brief lists "rests/cooldowns" among what persists. Router.rests is an in-memory Map (router/router.ts): a
  it("a rest set after a quota limit survives a restart", async () => {
    const f = await flow();
    f.ctx.router.rest("codex/a-1", 60 * 60_000, "QUOTA_EXHAUSTED: daily limit", "QUOTA_EXHAUSTED");
    const g = await restart(f);
    expect(g.ctx.router.resting().map((r) => r.key)).toContain("codex/a-1");
  }, 60_000);
});

describe("5. a corrupt settings file or vault index falls back safely, with a visible notice, never a crash loop", () => {
  const settingsAt = (userHome: string) => path.join(userHome, ".harness", "settings.json");
  const corrupt = (d: { userHome: string }) => {
    fs.mkdirSync(path.join(d.userHome, ".harness"), { recursive: true });
    fs.writeFileSync(settingsAt(d.userHome), '{"router": {"harnessOwnedWrites": tr');
  };

  it("a corrupt user settings.json: the server starts on defaults, the file is kept aside, and /api/health and the log say so", async () => {
    const f = await flow({ beforeStart: corrupt });
    const health = (await f.get<{ status: string; notices?: string[] }>("/api/health")).body;
    expect(health.status).toBe("ok");
    expect(health.notices?.some((n) => n.includes("settings.json") && n.includes("using defaults"))).toBe(true);
    expect(f.logs.some((l) => l.startsWith("warn:") && l.includes("settings.json"))).toBe(true);
    // The broken original is kept, byte for byte.
    const baks = fs.readdirSync(path.join(f.userHome, ".harness")).filter((n) => n.includes(".corrupt-") && n.endsWith(".bak"));
    expect(baks.length).toBe(1);
    expect(fs.readFileSync(path.join(f.userHome, ".harness", baks[0]!), "utf8")).toBe('{"router": {"harnessOwnedWrites": tr');
    // Defaults are in force, and the app works: a full turn.
    expect((await f.get<{ harnessOwnedWrites: boolean }>("/api/router")).body.harnessOwnedWrites).toBe(true);
    expect(replyText(await f.turn(await f.newSession(), PROMPT))).toContain("Done:");
    // A save then writes a good file and does not destroy the kept copy.
    expect((await f.put("/api/settings?scope=user", { settings: { outputStyle: "default" } })).status).toBe(200);
    expect(() => JSON.parse(fs.readFileSync(settingsAt(f.userHome), "utf8"))).not.toThrow();
    expect(fs.readdirSync(path.join(f.userHome, ".harness")).filter((n) => n.endsWith(".bak")).length).toBe(1);
    // Restart again (no crash loop): the file is good now, so no notice.
    const g = await restart(f);
    expect((await g.get<{ notices?: string[] }>("/api/health")).body.notices ?? []).toEqual([]);
  }, 120_000);

  it("a settings file that is JSON but not an object is treated the same way", async () => {
    const f = await flow({ beforeStart: (d) => { fs.mkdirSync(path.join(d.userHome, ".harness"), { recursive: true }); fs.writeFileSync(settingsAt(d.userHome), "[1,2,3]"); } });
    expect((await f.get<{ notices?: string[] }>("/api/health")).body.notices?.length).toBe(1);
    expect((await f.get<{ settings: Record<string, unknown> }>("/api/settings?scope=user")).body.settings).toEqual({});
  }, 60_000);

  it("a corrupt vault index: the key list starts empty with a notice, the file is kept aside, nothing throws", async () => {
    const f = await flow({
      vault: (dataDir) => new Vault({ dataDir, keyring: new KeyringStore(path.join(dataDir, "vault-index.json")), fileStore: null }),
      beforeStart: (d) => fs.writeFileSync(path.join(d.dataDir, "vault-index.json"), '{"version":1,"entries":{"provider:x":{"keyId":"provider:x","hi'),
    });
    const health = (await f.get<{ notices?: string[] }>("/api/health")).body;
    expect(health.notices?.some((n) => n.includes("vault-index.json") && n.includes("could not be read"))).toBe(true);
    expect((await f.get<{ keys: unknown[] }>("/api/vault/keys")).body.keys).toEqual([]);
    expect(fs.readdirSync(f.dataDir).some((n) => n.startsWith("vault-index.json.corrupt-"))).toBe(true);
    expect(replyText(await f.turn(await f.newSession(), PROMPT))).toContain("Done:");
  }, 60_000);
});

describe("6. the Gateway or its worker disappearing mid-run degrades to the rule router, with no hang", () => {
  it("the Gateway is killed while the brain call is in flight: the rules route, the turn finishes quickly", async () => {
    const gw = await startFakeGateway({ invokeDelayMs: 4_000 });
    gateways.push(gw);
    const f = await flow({ brain: "slow", gateway: gw, brainTimeoutMs: 30_000, agents: AGENTS() });
    const deps = (f.ctx.openclaw as unknown as { deps: { coldStartTimeoutMs?: number; warmUpTimeoutMs?: number } }).deps;
    deps.coldStartTimeoutMs = 30_000;
    deps.warmUpTimeoutMs = 30_000;
    const started = Date.now();
    const id = await f.newSession();
    const sent = f.post("/api/sessions/" + id + "/messages", { content: PROMPT });
    await sent;
    await new Promise((r) => setTimeout(r, 300));
    await gw.close(); // sockets destroyed: what a killed Gateway/worker looks like to the client
    const detail = await f.turn(id, "create a file named second.txt containing the word hello").catch(() => null);
    void detail;
    // The first turn must finish via the rules; wait for it.
    let d = await detailOf(f, id);
    for (let i = 0; i < 400 && d.busy; i++) {
      await new Promise((r) => setTimeout(r, 25));
      d = await detailOf(f, id);
    }
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(d.busy).toBe(false);
    expect(fs.existsSync(path.join(f.workspace, "hello.txt"))).toBe(true);
    expect(JSON.stringify(d.messages)).toContain("rule-based routing used");
    const st = (await f.get<{ status: { fallbacks: number } }>("/api/openclaw")).body.status;
    expect(st.fallbacks).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("the worker dies and the Gateway answers a tool error (500): rules route; the next prompt is not slower", async () => {
    const gw = await startFakeGateway({ leakInErrors: "worker exited with code 137" });
    gateways.push(gw);
    const f = await flow({ brain: "fake", gateway: gw, agents: AGENTS() });
    const id = await f.newSession();
    const t0 = Date.now();
    const d1 = await f.turn(id, PROMPT);
    expect(replyText(d1)).toContain("Done:");
    expect(JSON.stringify(d1.messages)).toContain("rule-based routing used");
    const t1 = Date.now();
    await f.turn(id, "create a file named again.txt containing the word hello");
    expect(Date.now() - t1).toBeLessThan(Math.max(8_000, (t1 - t0) * 3));
    expect((await f.get<{ status: { fallbacks: number; decisions: number } }>("/api/openclaw")).body.status).toMatchObject({ decisions: 0 });
  }, 90_000);

  it("the Gateway is gone before the prompt (connection refused): immediate fallback", async () => {
    const f = await flow({ brain: "down", agents: AGENTS() });
    const t = Date.now();
    const d = await f.turn(await f.newSession(), PROMPT);
    expect(Date.now() - t).toBeLessThan(15_000);
    expect(replyText(d)).toContain("Done:");
  }, 60_000);
});
