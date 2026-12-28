/**
 * Apps the user already has open are connected in the background at start-up, so the router can use them from
 * the first prompt. Nothing is launched and no window comes forward; a closed app is left for a prompt to pick.
 * In-memory chat window (mock): no real app is touched.
 */
import { describe, expect, it } from "vitest";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";

class OpenChat implements DesktopDriver {
  running = true;
  launches = 0;
  box = "";
  seq = 1;
  lines = ["How can I help today?"];
  sent: string[] = [];
  window: DesktopWindow = { hwnd: 4, pid: 4242, title: "Open Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\fake\\openchat.exe", version: "1" };
  supported() { return { ok: true as const }; }
  async listWindows(target: { exe?: string; pids?: number[] } = {}) {
    if (!this.running) return [];
    if (target.exe !== undefined && !this.window.exePath.toLowerCase().endsWith(target.exe.toLowerCase())) return [];
    return [this.window];
  }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return { hwnd: 4, pid: 4242, exe: "openchat" }; }
  async foreground() { return { ok: true, foreground: { hwnd: 4, pid: 4242, exe: "openchat" } }; }
  async snapshot() {
    this.seq++;
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = this.lines.map((l, i) => ({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, value: this.box, readOnly: false, rect: [10, 600, 800, 700] });
    nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    return { seq: this.seq, hwnd: 4, title: "Open Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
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
    this.lines.push(...message.split("\n").filter((l) => l !== ""));
    setTimeout(() => this.lines.push(/exactly one word: PONG/i.test(message) ? "PONG" : "Here is the answer."), 30);
  }
  abort() {}
  close() {}
}

function setup(opts: { allowed?: boolean; installed?: boolean; scanSaysRunning?: boolean } = {}) {
  const fake = new OpenChat();
  const manager = new DesktopManager({
    driver: fake,
    profiles: new ProfileStore(null),
    grants: { allowed: () => opts.allowed !== false, set: () => undefined },
    apps: () => [
      { id: "openchat", name: "Open Chat", exe: "openchat.exe", installed: opts.installed !== false, running: opts.scanSaysRunning !== false, desktop: {}, path: "C:\\fake\\openchat.exe" },
      { id: "closedchat", name: "Closed Chat", exe: "closedchat.exe", installed: true, running: false, desktop: {}, path: "C:\\fake\\closedchat.exe" },
    ],
    timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 4000, settleMs: 0 },
    openWaitMs: 1000,
    onDemand: () => true,
    launcher: async () => {
      fake.launches++;
      return { ok: false, status: "FAILED", reason: "the test never starts a program" };
    },
  });
  return { fake, manager };
}

describe("apps already open are connected at start-up", () => {
  it("connects the running app without starting anything, and leaves the closed one alone", async () => {
    const { fake, manager } = setup();
    const notes: string[] = [];
    const done = await manager.connectRunning({ onNote: (line) => notes.push(line) });
    expect(done.map((d) => [d.id, d.ok])).toEqual([["openchat", true]]);
    expect(fake.launches).toBe(0);
    expect(manager.readyApps().map((a) => a.id)).toEqual(["openchat"]);
    // The closed app has no profile: a prompt still opens it on demand.
    expect(manager.openableApps().map((a) => a.id)).toEqual(["closedchat"]);
    expect(notes.join("\n")).toContain("Open Chat: connected (desktop)");
  }, 20_000);

  it("skips an app the user switched off and one that is not installed", async () => {
    for (const opts of [{ allowed: false }, { installed: false }]) {
      const { fake, manager } = setup(opts);
      expect(await manager.connectRunning()).toEqual([]);
      expect(fake.launches).toBe(0);
      expect(fake.sent).toEqual([]);
    }
  });

  it("uses an app whose scan entry is a moment behind, because its window is really there", async () => {
    // The process scan has not caught up yet; the window list has. Connecting must not wait for the next scan.
    const { fake, manager } = setup({ scanSaysRunning: false });
    const done = await manager.connectRunning();
    expect(done.map((d) => [d.id, d.ok])).toEqual([["openchat", true]]);
    expect(fake.launches).toBe(0);
  }, 20_000);

  it("reports why an app could not be connected instead of throwing", async () => {
    const { fake, manager } = setup();
    fake.running = false;
    // The app list still says running (the scan is a moment old): the connect says why, and the pass goes on.
    const done = await manager.connectRunning({ perAppMs: 4000 });
    expect(done).toHaveLength(1);
    expect(done[0]?.ok).toBe(false);
    expect(done[0]?.note).toMatch(/not connected: /);
    expect(fake.launches).toBe(0);
  }, 20_000);
});

/** Microsoft Copilot's way: text goes in from behind, but nothing is sent unless its window has the focus. */
class NeedsFocus extends OpenChat {
  focused = false;
  held: string[] = [];
  override async foregroundInfo() { return this.focused ? { hwnd: 4, pid: 4242, exe: "openchat" } : { hwnd: 99, pid: 7, exe: "video" }; }
  override async foreground() { return { ok: this.focused, foreground: await this.foregroundInfo() }; }
  override async press(w: DesktopWindow, keys: string) { if (this.focused) await super.press(w, keys); }
  override async invoke() { return this.focused ? super.invoke() : "Send"; }
  async holdUnseen() { this.focused = true; this.held.push("held"); return { ok: true }; }
  async letBack(_w: DesktopWindow, to?: number) { this.focused = false; this.held.push("back to " + to); return { ok: true }; }
}

describe("Connect, on an app that sends only with the focus", () => {
  it("gives it the focus out of sight for the send, and the user's window back", async () => {
    const fake = new NeedsFocus();
    const manager = new DesktopManager({
      driver: fake,
      profiles: new ProfileStore(null),
      grants: { allowed: () => true, set: () => undefined },
      apps: () => [{ id: "openchat", name: "Open Chat", exe: "openchat.exe", installed: true, running: true, desktop: {}, path: "C:\\fake\\openchat.exe" }],
      timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 4000, settleMs: 0 },
      assist: { folder: () => "C:\\fake", loadMs: 50, settleMs: 0 },
    });
    const r = await manager.connect("openchat");
    expect(r.reason).toMatch(/round-tripped/);
    expect(r.ok).toBe(true);
    expect(fake.sent).toHaveLength(1);
    expect(fake.held[0]).toBe("held");
    expect(fake.held.at(-1)).toBe("back to 99");
    expect(fake.focused).toBe(false);
  }, 60_000);
});
