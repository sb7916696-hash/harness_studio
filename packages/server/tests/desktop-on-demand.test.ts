/** A prompt may open an installed desktop app that is closed or not connected yet. In-memory chat window (mock): no real app is touched. */
import type { HarnessModelRequest } from "@harness-studio/providers";
import { afterAll, describe, expect, it } from "vitest";
import { desktopAppsFrom, DesktopManager, ProfileStore, resolveAlias, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import type { DiscoveredApp } from "../src/desktop-scan.js";
import { makeTestApp, type TestApp } from "./helpers.js";

class ClosedChat implements DesktopDriver {
  open = false;
  launches = 0;
  box = "";
  seq = 1;
  lines = ["How can I help today?"];
  sent: string[] = [];
  window: DesktopWindow = { hwnd: 7, pid: 9001, title: "Closed Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\fake\\closedchat.exe", version: "1" };
  supported() { return { ok: true as const }; }
  async listWindows() { return this.open ? [this.window] : []; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return { hwnd: 7, pid: 9001, exe: "closedchat" }; }
  async foreground() { return { ok: true, foreground: { hwnd: 7, pid: 9001, exe: "closedchat" } }; }
  async snapshot() {
    this.seq++;
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = this.lines.map((l, i) => ({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, value: this.box, readOnly: false, rect: [10, 600, 800, 700] });
    nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    return { seq: this.seq, hwnd: 7, title: "Closed Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() { return this.box; }
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string) { this.box = text; return { method: "value" as const, clipboardRestored: true }; }
  async clear() { this.box = ""; return true; }
  async press(_w: DesktopWindow, keys: string) { if (keys === "ENTER" && this.box !== "") this.submit(); }
  async invoke() { if (this.box !== "") this.submit(); return "Send"; }
  async expand() { return "x"; }
  private submit() {
    const message = this.box;
    this.box = "";
    this.sent.push(message);
    this.lines.push(...message.split("\n"));
    setTimeout(() => this.lines.push(/exactly one word: PONG/i.test(message) ? "PONG" : "Here is the answer."), 30);
  }
  abort() {}
  close() {}
}

function setup(opts: { onDemand?: boolean; allowed?: boolean; installed?: boolean; startable?: boolean; alreadyOpen?: boolean } = {}) {
  const fake = new ClosedChat();
  if (opts.alreadyOpen === true) fake.open = true;
  const closed: number[] = [];
  const manager = new DesktopManager({
    driver: fake,
    profiles: new ProfileStore(null),
    grants: { allowed: () => opts.allowed !== false, set: () => undefined },
    apps: () => [{ id: "closedchat", name: "Closed Chat", exe: "closedchat.exe", installed: opts.installed !== false, running: fake.open, desktop: {}, path: "C:\\fake\\closedchat.exe" }],
    timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 4000, settleMs: 0 },
    openWaitMs: 3000,
    onDemand: () => opts.onDemand !== false,
    // Recorded instead of ending a real process: the test's window is not a program.
    closeStarted: (pid) => closed.push(pid),
    launcher: async () => {
      fake.launches++;
      if (opts.startable === false) return { ok: false, status: "FAILED", reason: "it did not start" };
      // The window appears a moment after the start, as with a real app.
      setTimeout(() => (fake.open = true), 700);
      return { ok: true, status: "launched", port: 1, reason: "started" };
    },
  });
  return { fake, manager, closed };
}

const req: HarnessModelRequest = { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "say something" }] }] };
const drain = async (m: DesktopManager) => {
  const out: Array<{ type: string; text?: string; error?: { detail: string } }> = [];
  for await (const e of m.stream("closedchat", req, new AbortController().signal)) out.push(e as never);
  return out;
};

describe("desktop apps opened when a prompt needs them", () => {
  it("offers a closed installed app, starts it, waits for its window, connects and answers", async () => {
    const { fake, manager } = setup();
    expect(manager.readyApps()).toEqual([]);
    expect(manager.openableApps()).toEqual([{ id: "closedchat", name: "Closed Chat" }]);
    // Listing candidates starts nothing.
    expect(fake.launches).toBe(0);
    const events = await drain(manager);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(events.filter((e) => e.type === "text-delta").map((e) => e.text).join("")).toContain("Here is the answer.");
    expect(fake.launches).toBe(1);
    expect(manager.readyApps().map((a) => a.id)).toEqual(["closedchat"]);
    expect(manager.openableApps()).toEqual([]);
  }, 20_000);

  it("starts a connected app again after the user closed it", async () => {
    const { fake, manager } = setup();
    await drain(manager);
    fake.open = false;
    const events = await drain(manager);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(fake.launches).toBe(2);
  }, 30_000);

  it("reports a start that fails and leaves the app alone for a while", async () => {
    const { fake, manager } = setup({ startable: false });
    const events = await drain(manager);
    expect(events.at(-1)?.error?.detail).toContain("could not be connected");
    expect(fake.sent).toEqual([]);
    expect(manager.openableApps()).toEqual([]);
  }, 20_000);

  it("lets the user choose an app by name whether it is closed, connected or failed a moment ago", async () => {
    const { manager } = setup();
    expect(manager.choosableApps()).toEqual([{ id: "closedchat", name: "Closed Chat", connected: false }]);
    await drain(manager);
    expect(manager.choosableApps()).toEqual([{ id: "closedchat", name: "Closed Chat", connected: true }]);
    expect(setup({ allowed: false }).manager.choosableApps()).toEqual([]);
    expect(setup({ installed: false }).manager.choosableApps()).toEqual([]);

    const failing = setup({ startable: false });
    await drain(failing.manager);
    // By itself nothing opens it again now; asked for by name it is tried again.
    expect(failing.manager.openableApps()).toEqual([]);
    expect(failing.manager.choosableApps().map((a) => a.id)).toEqual(["closedchat"]);
    await drain(failing.manager);
    expect(failing.fake.launches).toBe(1);
    for await (const e of failing.manager.stream("closedchat", req, new AbortController().signal, { named: true })) void e;
    expect(failing.fake.launches).toBe(2);
  }, 40_000);

  it("never opens an app that is switched off, not installed, or when automatic connections are off", async () => {
    for (const opts of [{ allowed: false }, { installed: false }, { onDemand: false }]) {
      const { fake, manager } = setup(opts);
      expect(manager.openableApps()).toEqual([]);
      const events = await drain(manager);
      expect(events.some((e) => e.type === "error")).toBe(true);
      expect(fake.launches).toBe(0);
    }
  });
});

describe("the app a prompt opened is closed again", () => {
  it("closes exactly the instance the run started, once its answer is in", async () => {
    const { manager, closed } = setup();
    const events = await drain(manager);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(closed).toEqual([9001]);
    expect(events.some((e) => e.type === "thinking-delta" && String(e.text).includes("Closed Closed Chat again"))).toBe(true);
  }, 20_000);

  it("leaves an app the user already had open alone", async () => {
    const { manager, closed } = setup({ alreadyOpen: true });
    const events = await drain(manager);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(closed).toEqual([]);
  }, 20_000);

  it("closes nothing when the app never started", async () => {
    const { manager, closed } = setup({ startable: false });
    await drain(manager);
    expect(closed).toEqual([]);
  }, 20_000);

  it("closes the app even when the run is stopped before the answer", async () => {
    const { manager, closed } = setup();
    const abort = new AbortController();
    const out: string[] = [];
    const run = (async () => {
      for await (const e of manager.stream("closedchat", req, abort.signal)) out.push(e.type);
    })();
    // Started, window found, then the user stops it.
    await new Promise((r) => setTimeout(r, 1100));
    abort.abort();
    await run;
    expect(closed).toEqual([9001]);
  }, 20_000);
});

describe("the router and closed desktop apps", () => {
  let app: TestApp | null = null;
  afterAll(async () => { await app?.app.close(); });

  it("offers an openable app for a task but not for small talk, and starts nothing while ranking", async () => {
    app = makeTestApp();
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
    const { fake, manager } = setup();
    app.ctx.modelRouter.setDesktop(manager);
    const task = await app.ctx.modelRouter.rank("medium");
    expect(task.map((c) => c.key)).toContain("closedchat/chat");
    const chat = await app.ctx.modelRouter.rank("easy", { conversation: true });
    expect(chat.map((c) => c.key)).not.toContain("closedchat/chat");
    expect(fake.launches).toBe(0);
  }, 120_000);
});

describe("a product with both a command line and a desktop app", () => {
  it("starts the desktop program, not the command-line shim found under the same id", () => {
    const found = [
      { id: "freebuff", name: "Freebuff", kind: "cli", path: "C:/npm/freebuff.cmd", running: false },
      { id: "freebuff", name: "Freebuff", kind: "gui", path: "C:/Programs/Freebuff/Freebuff.exe", running: false },
    ] as unknown as DiscoveredApp[];
    const app = desktopAppsFrom(() => found)().find((a) => a.id === "freebuff");
    expect(app?.path).toBe("C:/Programs/Freebuff/Freebuff.exe");
    expect(app?.installed).toBe(true);
  });
});

describe("Windows app execution aliases", () => {
  it("starts and looks for the program the alias points at", () => {
    expect(resolveAlias("C:/Users/x/WindowsApps/chat-desktop.exe", () => "C:/Program Files/WindowsApps/Chat_1/app/Chat.exe")).toMatch(/Chat_1.app.Chat\.exe$/);
  });

  it("leaves an ordinary program, or a link to something else, as it is", () => {
    expect(resolveAlias("C:/apps/Chat.exe", () => { throw new Error("not a link"); })).toBe("C:/apps/Chat.exe");
    expect(resolveAlias("C:/apps/Chat.exe", () => "C:/apps/folder")).toBe("C:/apps/Chat.exe");
  });
});
