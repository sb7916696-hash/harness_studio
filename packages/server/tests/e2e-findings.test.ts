/**
 * Live end-to-end findings F1-F7 (docs/engineering/live/e2e-full-run.md, fixes in e2e-fixes.md).
 * Mock / local-fixture only: stand-in agent runners, a fake OpenClaw Gateway, temp folders. No real CLI, app or model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/providers";
import { CLI_AGENTS, defFromHelp, type FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { canonicalAgentId, Connections, preferNonInteractive, type Connection } from "../src/router/connect.js";
import { ProbeConsent } from "../src/router/probe-consent.js";
import { clarifyingQuestion, ModelRouter, saysGoAhead, type RouteState } from "../src/router/models.js";
import { Router, type Decision } from "../src/router/router.js";
import type { Way } from "../src/router/cli-text.js";
import type { Chunk, Runner, RunRequest } from "../src/router/transports.js";
import { requestKey, readPluginCause } from "../src/openclaw/causes.js";
import { OpenClawService, type OpenClawServiceDeps, type SecretVault } from "../src/openclaw/service.js";
import { finishRoutedTurn, turnChanges } from "../src/session/verify-turn.js";
import { LiveTask } from "../src/session/live-task.js";
import { TaskStore } from "../src/session/task-state.js";
import { defaultDecide, startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";

let gw: FakeGateway | null = null;
const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-e2e-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await gw?.close();
  gw = null;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const HELP = `usage: tool [options]
  --mode <mode>      Set the agent execution mode (plan)
  --print <prompt>   run one prompt and print the answer`;
const def = defFromHelp("e2etool", HELP)!;
if (!CLI_AGENTS.some((d) => d.id === def.id)) CLI_AGENTS.push(def);
const agent = { id: def.id, name: "Tool", ready: true, version: "1.0" };

function fakeRunner(count: { n: number }): Runner {
  return async function* () {
    count.n++;
    yield { type: "text", text: '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>' };
    yield { type: "exit", code: 0, stderr: "" };
  };
}
const hooks = (count: { n: number }, consent: ProbeConsent) => ({ run: fakeRunner(count), help: async () => HELP, locate: async () => "C:/fake/tool.exe", consent });

describe("F1: real prompts only with the user's permission", () => {
  it("connecting and scanning stay read-only; the explicit test allows, sends and is remembered; a 'no' stops it", async () => {
    const dir = tmp();
    const allowFile = path.join(dir, "agent-consent.json");
    const file = path.join(dir, "cli-connections.json");
    const sent = { n: 0 };
    const conns = new Connections(file, hooks(sent, new ProbeConsent(allowFile)));
    await conns.connectAll([agent], { force: true });
    expect(sent.n).toBe(0);
    expect(conns.stateOf(agent.id)).toBe("not tested");
    expect(conns.wayFor(agent.id)).toBeNull();
    expect(conns.consentList().allowed).toEqual([]);
    expect(conns.describeTest(agent.id)).toMatch(/real prompts/);

    const tested = await conns.testConnection(agent.id, agent)!;
    expect(tested.state).toBe("connected");
    expect(sent.n).toBeGreaterThan(0);
    expect(new ProbeConsent(allowFile).list().allowed).toEqual([agent.id]);

    conns.setConsent(agent.id, false);
    expect(conns.wayFor(agent.id)).toBeNull();
    const before = sent.n;
    await conns.connect(agent, { force: true });
    expect(sent.n).toBe(before);
  });

  it("a proof stored for an agent that was never allowed is not kept on restart", () => {
    const file = path.join(tmp(), "cli-connections.json");
    const old: Connection = { agentId: agent.id, name: "Tool", agentVersion: "1.0", state: "connected", transport: "CLI-HEADLESS", way: { id: "w", args: [], inline: true, structured: false, transport: "CLI-HEADLESS" }, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: Date.now(), finder: 11 };
    new Connections(file).set(old);
    const again = new Connections(file, { consent: new ProbeConsent(null) });
    expect(again.stateOf(agent.id)).toBe("not tested");
    expect(again.wayFor(agent.id)).toBeNull();
  });
});

const listed = (agentId: string): Listed => ({ agentId, modelId: "m-1", label: agentId, access: "login", tier: tierOf("m-1"), quotaGroup: agentId + ":m", contextWindow: null, tools: true, reasoning: null, released: null });
const FOUND: FoundCliAgent[] = ["codex", "opencode"].map((id) => ({ id, name: id, path: "x", acp: false, ready: true }));
async function pool(): Promise<ModelPool> {
  const p = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [listed(id)], probe: async () => ({ ok: true, ms: 1, output: "" }) });
  p.setBudget({ autoVerify: false });
  await p.refresh(["codex", "opencode"]);
  return p;
}

describe("F1/F2: the model pool and the router", () => {
  it("automatic model tests skip agents that are not allowed", async () => {
    const p = await pool();
    p.mayAutoTest = (id) => id === "opencode";
    await p.verifyGroups();
    const tested = p.view().models.filter((m) => m.probe !== undefined).map((m) => m.agentId);
    expect(tested).toEqual(["opencode"]);
  });

  it("an agent with no proved way is never ranked, not even for a whole task with direct access on", async () => {
    const mr = new ModelRouter(new Router(await pool(), { agents: async () => FOUND }));
    mr.setPolicy({ mayActDirectly: () => true });
    mr.setConnections({ wayFor: () => null, stateOf: () => "not tested" } as never);
    for (const level of ["easy", "medium", "hard"] as const) expect(await mr.rank(level)).toEqual([]);
    expect(mr.describeRejections()).toMatch(/no proved way in/);
    mr.setConnections({ wayFor: (id: string) => (id === "opencode" ? { id: "w", args: [], inline: true, structured: false, transport: "CLI-HEADLESS", model: "m-1" } : null), stateOf: () => undefined } as never);
    const ranked = await mr.rank("hard");
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.every((c) => c.key.startsWith("opencode/"))).toBe(true);
  });
});

describe("F3: one id per agent, the documented non-interactive way", () => {
  it("a command the table knows gets the table's id; an old auto- record moves to it", () => {
    expect(canonicalAgentId("opencode")).toBe("opencode");
    expect(canonicalAgentId("C:/x/opencode.cmd")).toBe("opencode");
    expect(canonicalAgentId("somethingelse")).toBe("auto-somethingelse");
    const file = path.join(tmp(), "c.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, agents: { "auto-opencode": { agentId: "auto-opencode", name: "OpenCode", agentVersion: "1", state: "connected", transport: "CLI-HEADLESS", way: null, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: Date.now() } } }));
    const c = new Connections(file);
    expect(c.view().map((x) => x.agentId)).toEqual(["opencode"]);
    expect(c.wayFor("opencode")).toBeNull();
  });

  it("`--prompt` (the TUI flag) is dropped when the help lists `run`", () => {
    const way = (args: string[]): Way => ({ args, inline: true, structured: false, transport: "CLI-HEADLESS" });
    const ways = [way(["--prompt", "{prompt}"]), way(["run", "{prompt}"])];
    const help = "Commands:\n  opencode serve      starts a server\n  opencode run [message..]  run with a message\n";
    expect(preferNonInteractive(ways, help).map((w) => w.args[0])).toEqual(["run"]);
    expect(preferNonInteractive(ways, "Options:\n  --prompt  the prompt\n")).toHaveLength(2);
  });
});

function brainService(g: FakeGateway, deps: Partial<OpenClawServiceDeps> = { warmUpOnStart: false }, patch: Record<string, unknown> = {}) {
  let doc: Record<string, unknown> = { openclaw: { enabled: true, useBrain: true, baseUrl: g.url, ...patch } };
  const vault: SecretVault = { read: async () => g.token, write: async () => 0, delete: async () => false };
  return new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault, ...deps });
}
const queue = [{ kind: "direct", key: "groq/x", label: "g", tier: "balanced", score: 1, why: "", model: { providerId: "groq", modelId: "x", label: "x", free: true, local: false, tools: true, contextWindow: 1 } }] as never;
const rating = { level: "easy", confidence: 0.5, why: [] } as const;

describe("F4: the plugin's own cause is found", () => {
  it("also for a prompt longer than the decision state (the plugin keys on what it was sent)", () => {
    const prompt = "x".repeat(7000);
    const file = path.join(tmp(), "f.jsonl");
    fs.writeFileSync(file, JSON.stringify({ at: 10, key: requestKey(prompt.slice(0, 6000)), cause: "timeout" }) + "\n");
    expect(readPluginCause(file, prompt, 0)).toEqual({ cause: "timeout" });
  });
});

describe("F5: a cold model is called warming_up", () => {
  it("first real call times out: cause warming_up, once; the next timeout is a plain timeout", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 600 });
    const s = brainService(gw, { warmUpOnStart: false, warmUpTimeoutMs: 50, coldStartTimeoutMs: 200 }, { timeoutMs: 150 });
    await s.warmUp();
    const first = await s.advise({ prompt: "fix the bug", rating, queue });
    expect(first?.note).toMatch(/\(warming_up,/);
    expect((await s.status()).failureCauses).toEqual({ warming_up: 1 });
    expect((await s.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/\(timeout,/);
  });

  it("after the cold timeout it re-warms in the background and prompts do not wait", async () => {
    let slow = false;
    const srv = await startFakeGateway();
    gw = srv;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (slow) await new Promise((resolve, reject) => { const t = setTimeout(resolve, 400); init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(init.signal!.reason as Error); }); });
      return fetch(url, init);
    };
    const s = brainService(srv, { fetchImpl, warmUpTimeoutMs: 100, coldStartTimeoutMs: 100, startingBackoffMs: 50, startingMaxMs: 5_000 }, { timeoutMs: 100 });
    await new Promise((r) => setTimeout(r, 150)); // the start-up warm-up
    slow = true; // the model server was restarted
    expect((await s.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/warming_up/);
    const t = Date.now();
    expect((await s.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/warming up \(warming_up/);
    expect(Date.now() - t).toBeLessThan(80);
    slow = false;
    await new Promise((r) => setTimeout(r, 600));
    expect((await s.status()).warmUp?.state).toBe("ok");
    expect((await s.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/OpenClaw brain \(/);
  });
});

describe("F7: needs_information stops and asks", () => {
  async function build() {
    gw = await startFakeGateway({ decide: (a) => ({ ...defaultDecide(a), ...(a.questions.unclear !== undefined ? { intent: "unclear", level: "none", unclear: "ambiguous_request" } : {}) }) });
    const service = brainService(gw);
    const mr = new ModelRouter(new Router(await pool(), { agents: async () => FOUND }));
    const calls: string[] = [];
    mr.setConnections({ wayFor: () => ({ id: "w", args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS", model: null }), markUnavailable: () => undefined } as never);
    mr.setCliRunner(async function* (req: RunRequest): AsyncGenerator<Chunk> {
      calls.push(req.agentId);
      yield { type: "text", text: "done" };
      yield { type: "exit", code: 0, stderr: "" };
    });
    mr.setBrain((input) => service.advise(input));
    const store = new TaskStore({ file: null });
    const begun = LiveTask.begin(store, { workspace: "C:/work", request: "make it better", sessionId: "s", turnId: "t" });
    if (!begun.ok) throw new Error(begun.reason);
    const state: RouteState = { key: "k", current: null, queue: [], rating: null, resolve: async () => { throw new Error("no direct models"); }, live: () => begun.task };
    const run = async (text: string) => {
      let said = "";
      const message: CanonicalMessage = { id: "u", role: "user", blocks: [{ kind: "text", text }] };
      for await (const e of mr.stream(state, { model: "x", messages: [message], tools: [] } as never, "C:/work", new AbortController().signal)) if (e.type === "text-delta") said += e.text;
      return said;
    };
    return { run, calls, store, task: begun.task };
  }

  it("asks the question, runs nothing, leaves the task waiting; the answer then runs", async () => {
    const { run, calls, store, task } = await build();
    expect(await run("make the stats thing better")).toBe(clarifyingQuestion("ambiguous_request"));
    expect(calls).toEqual([]);
    const id = task.ids()!.taskId;
    task.finish({ stopReason: "stop", cancelled: false, verification: null, changedFiles: false });
    expect(store.get(id)?.status).toBe("SUSPENDED");
    await run("add a median function");
    expect(calls.length).toBe(1);
  });

  it("'just do it' is not stopped", async () => {
    const { run, calls } = await build();
    await run("make the stats thing better, just do it");
    expect(calls.length).toBe(1);
    expect(saysGoAhead("use your best judgement")).toBe(true);
    expect(saysGoAhead("do it carefully")).toBe(false);
  });
});

describe("F7: changes made by an agent's own tools are verified, with repair", () => {
  it("runs the detected test command and repairs a failure although Harness-Studio wrote nothing", async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    const decision: Decision = { at: 1, prompt: "add median", rating: { level: "medium", confidence: 1, why: [] }, picked: "opencode/default", tried: [], actedFiles: [{ path: "src/stats.mjs", change: "created" }] };
    let runs = 0;
    const repairs: string[] = [];
    const out = await finishRoutedTurn({
      workspaceRoot: ws, userHome: tmp(), projectTrusted: false, before: new Map(), rows: () => [],
      exec: async () => (++runs === 1 ? { text: "1 failing", exitCode: 1 } : { text: "ok", exitCode: 0 }),
      repair: async (p) => { repairs.push(p); return true; },
      signal: () => undefined, decisions: () => [decision], title: () => null,
      scope: { round: 0, held: [] } as never, ledger: { append: () => undefined } as never,
      publish: { begin: () => undefined, report: () => undefined },
    });
    expect(runs).toBe(2);
    expect(repairs[0]).toMatch(/Verification failed: npm test/);
    expect(out.verification).toMatchObject({ status: "pass", command: "npm test" });
    expect(out.report).toContain("src/stats.mjs");
  });

  it("merges the agent's changes with the harness's own writes, one entry per path", () => {
    const d = { actedFiles: [{ path: "a", change: "created" }, { path: "b", change: "modified" }] } as unknown as Decision;
    expect(turnChanges([{ path: "a", change: "modified" }], [d])).toEqual([{ path: "a", change: "modified" }, { path: "b", change: "modified" }]);
  });
});
