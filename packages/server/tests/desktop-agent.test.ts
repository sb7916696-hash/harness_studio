/**
 * Desktop apps in the router, with an injected fake DesktopDriver (no real window is touched): grant, Connect, candidates,
 * a routed prompt whose `<tool_call>` reply Harness-Studio runs, the outcome ledger, and every safety rule.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { DesktopManager, desktopService, ProfileStore, setDesktopManager, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { chromeNames, contentLines, extractReply, findInput, withoutEchoedCalls } from "../src/router/desktop/heuristics.js";
import { RouterSettings } from "../src/router/index.js";
import { SettingsController } from "../src/settings.js";
import { makeTestApp, waitFor, freshDir, type TestApp } from "./helpers.js";

/** A chat window that lives in memory: a greeting, a message box, a Send button, a reply that streams in. */
class FakeChat implements DesktopDriver {
  calls: string[] = [];
  lines: string[] = ["How can I help today?"];
  box = "";
  sent: string[] = [];
  seq = 1;
  aborted = 0;
  active = 0;
  maxActive = 0;
  order: string[] = [];
  support: ReturnType<DesktopDriver["supported"]> = { ok: true };
  /** What it answers; a function of the message. */
  reply: (message: string, n: number) => string = (m) => (/exactly one word: PONG/i.test(m) ? "PONG" : "Done.");
  delayMs = 40;
  window: DesktopWindow = { hwnd: 777, pid: 9001, title: "Fake Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\fake\\fakechat.exe", version: "1.2.3" };

  supported() {
    return this.support;
  }
  private log(op: string) {
    this.calls.push(op);
  }
  async listWindows() {
    this.log("listWindows");
    return [this.window];
  }
  async ancestors() {
    this.log("ancestors");
    return [{ pid: 1, exe: "node.exe" }, { pid: 2, exe: "vitest.exe" }];
  }
  async foregroundInfo() {
    return { hwnd: 777, pid: 9001, exe: "fakechat" };
  }
  async foreground() {
    this.log("foreground");
    return { ok: true, foreground: { hwnd: 777, pid: 9001, exe: "fakechat" } };
  }
  async snapshot() {
    this.log("snapshot");
    this.seq++;
    const nodes: UiaNode[] = [];
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    this.lines.forEach((l, i) => nodes.push({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, value: this.box, readOnly: false, rect: [10, 600, 800, 700] });
    nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    return { seq: this.seq, hwnd: 777, title: "Fake Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() {
    return this.box;
  }
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string) {
    this.log("insert");
    if (this.box !== "") throw Object.assign(new Error("not empty"), { code: "NOT_EMPTY" });
    this.box = text;
    return { method: "value" as const, clipboardRestored: true };
  }
  async clear() {
    this.box = "";
    return true;
  }
  async press(_w: DesktopWindow, keys: string) {
    this.log("press " + keys);
    if (keys === "ENTER" && this.box !== "") this.submit();
  }
  async invoke() {
    this.log("invoke");
    return "Send";
  }
  async expand() {
    return "x";
  }
  private submit() {
    const message = this.box;
    this.box = "";
    this.sent.push(message);
    this.lines.push(...message.split("\n"));
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.order.push("begin:" + message.slice(0, 12));
    const n = this.sent.length;
    setTimeout(() => {
      this.lines.push(this.reply(message, n));
      this.active--;
      this.order.push("end:" + message.slice(0, 12));
    }, this.delayMs);
  }
  abort() {
    this.aborted++;
  }
  close() {}
}

const apps = [{ id: "fakechat", name: "Fake Chat", exe: "fakechat.exe", installed: true, running: true, desktop: {} }];
const timing = { pollMs: 20, quietMs: 100, replyTimeoutMs: 4000, settleMs: 0 };

function managerFor(fake: FakeChat, opts: { allowed?: Set<string>; hostChain?: () => Promise<Array<{ pid: number; exe: string }>>; apps?: typeof apps } = {}) {
  const allowed = opts.allowed ?? new Set<string>();
  const manager = new DesktopManager({
    driver: fake,
    profiles: new ProfileStore(null),
    grants: { allowed: (id) => allowed.has(id), set: (id, on) => void (on ? allowed.add(id) : allowed.delete(id)) },
    apps: () => opts.apps ?? apps,
    timing,
    ...(opts.hostChain !== undefined ? { hostChain: opts.hostChain } : {}),
  });
  return { manager, allowed };
}

const req = (text: string): HarnessModelRequest => ({ model: "x", system: "", tools: [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text }] }] });
const drain = async (g: AsyncIterable<{ type: string }>) => {
  const out: Array<Record<string, unknown>> = [];
  for await (const e of g) out.push(e as never);
  return out;
};

const testApps: TestApp[] = [];
afterAll(async () => {
  for (const a of testApps) await a.app.close();
});

describe("nothing drives an app by itself", () => {
  it("start-up and Connections.connectAll never touch the desktop driver", async () => {
    const app = makeTestApp();
    testApps.push(app);
    // The default driver is now the hybrid (DevTools first, UI Automation second); the PowerShell driver is its `uia` member.
    const top = app.ctx.desktop.driver as unknown as { uia?: unknown; starts: number; running: boolean };
    const real = (top.uia ?? top) as { starts: number; running: boolean };
    await app.ctx.connections.connectAll([]);
    await app.app.inject({ method: "GET", url: "/api/router/desktop" });
    expect(real.starts).toBe(0);
    expect(real.running).toBe(false);
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
    // With a fake driver behind the same wiring: still nothing.
    const fake = new FakeChat();
    const { manager } = managerFor(fake, { allowed: new Set(["fakechat"]) });
    (app.ctx as { desktop: DesktopManager }).desktop = manager;
    app.ctx.modelRouter.setDesktop(manager);
    // An id no catalog knows: the ladder runs its bookkeeping and spawns nothing on this machine.
    await app.ctx.connections.connectAll([{ id: "no-such-agent", name: "No Such Agent", ready: false, version: "1" }]);
    await app.ctx.modelRouter.rank("medium");
    await app.app.inject({ method: "GET", url: "/api/router/desktop" });
    expect(fake.calls).toEqual([]);
  }, 120_000);

  it("an ungranted app is never driven, whatever asks", async () => {
    const fake = new FakeChat();
    const { manager } = managerFor(fake);
    const stream = await drain(manager.stream("fakechat", req("do it"), new AbortController().signal));
    expect(stream[0]).toMatchObject({ type: "error" });
    expect(String((stream[0] as { error: { detail: string } }).error.detail)).toMatch(/switched off/); // owner-approved spec change: the default is allowed, "off" is the user's own switch
    const result = await manager.connect("fakechat");
    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toMatch(/switched off/); // owner-approved spec change
    expect(await desktopService.connect("fakechat")).toMatchObject({ ok: false });
    expect(fake.calls).toEqual([]);
    expect(manager.readyApps()).toEqual([]);
  });
});

describe("consent and grants", () => {
  it("one global consent allows every registry app unless it was switched off; without it only apps turned on one by one", () => {
    const dir = freshDir();
    const settings = new SettingsController({ workspaceRoot: dir, userHome: dir, isProjectTrusted: () => false, log: () => undefined });
    const rs = new RouterSettings(settings);
    // owner-approved spec change: desktop control is ON by default; the user can switch it (or one app) off and it stays off.
    expect(rs.desktopConsent).toBe(true);
    expect(rs.desktopAllowed("chatgpt")).toBe(true);
    rs.setDesktopAllowed("copilot", false);
    expect(rs.desktopAllowed("copilot")).toBe(false);
    expect(rs.desktopAllowed("chatgpt")).toBe(true);
    rs.setDesktopConsent(false);
    expect(rs.desktopAllowed("chatgpt")).toBe(false);
    rs.setDesktopConsent(true);
    // Saved in the user's settings file and read back.
    const again = new RouterSettings(settings);
    expect(again.desktopConsent).toBe(true);
    expect(again.desktopAllowed("copilot")).toBe(false);
    expect(again.desktopAllowed("gemini-app")).toBe(true);
  });
});

describe("a desktop app as a routed model", () => {
  it("grant → Connect → candidate (ranking and inventory) → routed prompt → <tool_call> → harness writes the file → outcome recorded", async () => {
    const app = makeTestApp();
    testApps.push(app);
    const fake = new FakeChat();
    const { manager } = managerFor(fake);
    (app.ctx as { desktop: DesktopManager }).desktop = manager;
    app.ctx.modelRouter.setDesktop(manager);
    setDesktopManager(manager);
    app.ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false });
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
    // Ungranted: listed, but not a candidate.
    let view = (await app.app.inject({ method: "GET", url: "/api/router/desktop" })).json<{ apps: Array<{ id: string; state: string; allowed: boolean }> }>();
    expect(view.apps[0]).toMatchObject({ id: "fakechat", state: "ungranted", allowed: false });
    expect((await app.ctx.modelRouter.rank("medium")).some((c) => c.kind === "desktop-text")).toBe(false);
    // Connect before the grant is refused.
    const refused = (await app.app.inject({ method: "POST", url: "/api/router/desktop/fakechat/connect" })).json<{ result: { ok: boolean; reason: string } }>();
    expect(refused.result.ok).toBe(false);
    expect(fake.calls).toEqual([]);
    // Grant, then Connect.
    expect((await app.app.inject({ method: "PUT", url: "/api/router/desktop/fakechat", payload: { allowed: true } })).statusCode).toBe(200);
    view = (await app.app.inject({ method: "GET", url: "/api/router/desktop" })).json();
    expect(view.apps[0]).toMatchObject({ state: "granted", allowed: true });
    expect(fake.calls).toEqual([]);
    const connected = (await app.app.inject({ method: "POST", url: "/api/router/desktop/fakechat/connect" })).json<{ result: { ok: boolean; reason: string }; apps: Array<{ state: string; profile: { send: string } }> }>();
    expect(connected.result.ok, connected.result.reason).toBe(true);
    expect(connected.apps[0]!.state).toBe("ready");
    expect(connected.apps[0]!.profile.send).toBe("enter");
    expect(fake.sent).toEqual(["Reply with exactly one word: PONG"]);
    // Candidate with explain fields, in the ranking and in the inventory.
    const ranking = (await app.app.inject({ method: "GET", url: "/api/router/ranking?level=medium" })).json<{ candidates: Array<{ key: string; kind: string; explain: { reasons: string[]; cost: string } }> }>();
    const cand = ranking.candidates.find((c) => c.kind === "desktop-text")!;
    expect(cand.key).toBe("fakechat/chat");
    expect(cand.explain.reasons.length).toBeGreaterThan(0);
    expect(cand.explain.cost).toBe("login");
    const inv = (await app.app.inject({ method: "GET", url: "/api/inventory/candidates" })).json<{ candidates: Array<{ app: string; via: string; routable: boolean }> }>();
    expect(inv.candidates.find((c) => c.app === "fakechat")).toMatchObject({ via: "desktop", routable: true });
    // A routed prompt: the app writes a command, Harness-Studio runs it.
    fake.reply = (_m, n) => (n === 2 ? 'Writing it.\n<tool_call>{"name": "Write", "arguments": {"file_path": "from-chatbot.txt", "content": "made by Harness-Studio"}}</tool_call>' : "All done: the file is there.");
    const created = await app.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: app.workspace, providerId: "router", modelId: "auto", mode: "bypass" } });
    const id = created.json<{ id: string }>().id;
    await app.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content: "create the file from-chatbot.txt for me" } });
    await waitFor(async () => (await app.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<{ busy: boolean; messages: Array<{ role: string }> }>(), (d) => !d.busy && d.messages.some((m) => m.role === "assistant"), 60_000, "turn");
    expect(fs.readFileSync(path.join(app.workspace, "from-chatbot.txt"), "utf8")).toBe("made by Harness-Studio");
    // The prompt the chat got was Harness-Studio's text protocol; the second step carried the tool result.
    expect(fake.sent[1]).toContain("You are the brain inside Harness-Studio");
    expect(fake.sent[2]).toMatch(/RESULT \(ok\)/);
    // Recorded as an outcome under the app and its way in.
    const outcomes = (await app.app.inject({ method: "GET", url: "/api/outcomes" })).json<{ outcomes: Array<{ app: string; via: string; result: string }> }>().outcomes;
    expect(outcomes.some((o) => o.app === "fakechat" && o.via === "desktop-text" && o.result === "pass")).toBe(true);
    // Turning the app off removes it from the candidates again.
    await app.app.inject({ method: "PUT", url: "/api/router/desktop/fakechat", payload: { allowed: false } });
    expect((await app.ctx.modelRouter.rank("medium")).some((c) => c.kind === "desktop-text")).toBe(false);
  }, 120_000);
});

describe("safety rules", () => {
  it("two simultaneous runs on one app go one after the other", async () => {
    const fake = new FakeChat();
    fake.delayMs = 150;
    const { manager } = managerFor(fake, { allowed: new Set(["fakechat"]) });
    expect((await manager.connect("fakechat")).ok).toBe(true);
    fake.order = [];
    const [a, b] = await Promise.all([drain(manager.stream("fakechat", req("first question"), new AbortController().signal)), drain(manager.stream("fakechat", req("second question"), new AbortController().signal))]);
    expect(a.at(-1)).toMatchObject({ type: "finish" });
    expect(b.at(-1)).toMatchObject({ type: "finish" });
    expect(fake.maxActive).toBe(1);
    expect(fake.order.map((o) => o.split(":")[0])).toEqual(["begin", "end", "begin", "end"]);
  }, 60_000);

  it("stop aborts a run, releases the lock and the next run works", async () => {
    const fake = new FakeChat();
    const { manager } = managerFor(fake, { allowed: new Set(["fakechat"]) });
    expect((await manager.connect("fakechat")).ok).toBe(true);
    fake.delayMs = 5000;
    const ctl = new AbortController();
    const running = drain(manager.stream("fakechat", req("long job"), ctl.signal));
    await waitFor(async () => fake.sent.length, (n) => n >= 2, 10_000, "sent");
    expect(manager.view()[0]!.busy).toBe(true);
    expect(manager.stop("fakechat")).toBe(true);
    const out = await running;
    expect(out.some((e) => e.type === "finish" || e.type === "tool-call")).toBe(false);
    expect(fake.aborted).toBeGreaterThan(0);
    expect(manager.view()[0]!.busy).toBe(false);
    fake.delayMs = 40;
    fake.box = "";
    const next = await drain(manager.stream("fakechat", req("after the stop"), new AbortController().signal));
    expect(next.at(-1)).toMatchObject({ type: "finish" });
  }, 60_000);

  it("refuses terminals, the host chain, a program called Claude that is not the registry's own chat app, and says unsupported on another platform", async () => {
    const fake = new FakeChat();
    const terminal = [{ id: "term", name: "Terminal", exe: "WindowsTerminal.exe", installed: true, running: true, desktop: {} }];
    const t = managerFor(fake, { allowed: new Set(["term"]), apps: terminal });
    expect((await t.manager.connect("term")).reason).toMatch(/terminal, a browser/);
    const claude = [{ id: "claude", name: "Claude Desktop", exe: "claude.exe", installed: true, running: true, desktop: {} }];
    const c = managerFor(fake, { allowed: new Set(["claude"]), apps: claude });
    expect((await c.manager.connect("claude")).reason).toMatch(/^refused: .*claude\.exe/);
    const chain = managerFor(fake, { allowed: new Set(["fakechat"]), hostChain: async () => [{ pid: 9001, exe: "fakechat.exe" }] });
    expect((await chain.manager.connect("fakechat")).reason).toMatch(/process chain that runs Harness-Studio/);
    expect(fake.sent).toEqual([]);
    const other = new FakeChat();
    other.support = { ok: false, reason: "unsupported on this platform (linux)" };
    const u = managerFor(other, { allowed: new Set(["fakechat"]) });
    expect(u.manager.view()[0]).toMatchObject({ state: "unsupported" });
    expect((await u.manager.connect("fakechat")).status).toBe("unsupported");
    expect(other.calls).toEqual([]);
  });

  it("a failed probe stores no profile; a reply that is not PONG is reported", async () => {
    const fake = new FakeChat();
    fake.reply = () => "I am a talkative chatbot";
    const { manager } = managerFor(fake, { allowed: new Set(["fakechat"]) });
    const r = await manager.connect("fakechat");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/did not round-trip/);
    expect(manager.profile("fakechat")).toBeNull();
    expect(manager.view()[0]!.state).toBe("failed");
  }, 30_000);

  it("a message box that already holds the user's text is never overwritten", async () => {
    const fake = new FakeChat();
    fake.box = "my half-written message";
    const { manager } = managerFor(fake, { allowed: new Set(["fakechat"]) });
    const r = await manager.connect("fakechat");
    expect(r.ok).toBe(false);
    expect(fake.sent).toEqual([]);
    expect(fake.box).toBe("my half-written message");
  });
});

describe("reading a chat window", () => {
  const n = (over: Partial<UiaNode>): UiaNode => ({ id: "x", type: "Text", name: "", automationId: "", className: "", rect: [0, 0, 100, 20], focusable: false, enabled: true, offscreen: false, depth: 1, ...over });

  it("takes the new text after the prompt, keeps a reply that equals a piece of the prompt, drops chrome and the echo", () => {
    const prompt = "Reply with exactly one word: PONG";
    const before = ["How can I help?", "old message", "PONG"];
    const after = ["How can I help?", "old message", "PONG", "Reply with exactly one word: PONG", "PONG", "Regenerate", "Copy"];
    const r = extractReply(before, after, prompt, new Set(["Regenerate", "Copy"]));
    expect(r.text).toBe("PONG");
    expect(r.echoFound).toBe(true);
  });

  it("drops a screen-reader announcement that repeats a shown line", () => {
    const r = extractReply([], ["Reply with exactly one word: PONG", "Response complete: PONG", "PONG"], "Reply with exactly one word: PONG", new Set());
    expect(r.text).toBe("PONG");
  });

  it("never lets the prompt's own example command through", () => {
    const prompt = 'Do it.\n<tool_call>{"name": "Write", "arguments": {"file_path": "hello.js", "content": "1"}}</tool_call>';
    const echoed = 'Sure.\n<tool_call>{"name": "Write", "arguments": {"file_path": "hello.js", "content": "1"}}</tool_call>\n<tool_call>{"name": "Write", "arguments": {"file_path": "real.js", "content": "2"}}</tool_call>';
    const cleaned = withoutEchoedCalls(echoed, prompt);
    expect(cleaned).not.toContain("hello.js");
    expect(cleaned).toContain("real.js");
  });

  it("finds the message box generically: not the search box, not read-only, multiline and lowest first", () => {
    const nodes = [
      n({ id: "s", type: "Edit", name: "Search chats", focusable: true, rect: [0, 10, 200, 30] }),
      n({ id: "a", type: "Edit", name: "Address and search bar", focusable: true, rect: [0, 0, 0, 0] }),
      n({ id: "d", type: "Document", name: "Page", focusable: true, value: "http://x", readOnly: true, rect: [0, 40, 900, 700] }),
      n({ id: "m", type: "Edit", name: "Message", focusable: true, rect: [10, 600, 800, 700] }),
      n({ id: "o", type: "Edit", name: "Optional note", focusable: true, rect: [10, 300, 400, 330] }),
    ];
    expect(findInput(nodes)?.node.id).toBe("m");
    expect(contentLines([n({ name: "hi" }), n({ type: "Button", name: "Send" })])).toEqual(["hi"]);
    expect([...chromeNames([n({ type: "Button", name: "Send" })])]).toEqual(["Send"]);
  });
});
