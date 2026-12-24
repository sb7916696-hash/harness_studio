/** One reused chat per desktop app and live activity while it answers. In-memory chat window (mock). */
import type { HarnessModelRequest } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { describeActivity, readActivity } from "../src/router/desktop/activity.js";
import { chatMemory, ensureHarnessChat, newMarker } from "../src/router/desktop/harness-chat.js";
import { DesktopDriverError, DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";

/** A chat app with several chats, a list of them and a New chat button. A chat is titled after its first line. */
class Chats implements DesktopDriver {
  chats: Array<{ lines: string[] }> = [{ lines: ["My own private conversation about holidays"] }];
  at = 0;
  box = "";
  seq = 1;
  thinkingMs = 30;
  sentInto: number[] = [];
  private ids = new Map<string, () => void>();
  private thinking = false;
  window: DesktopWindow = { hwnd: 5, pid: 90, title: "Chats", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:/fake/chats.exe", version: "1" };
  supported() { return { ok: true as const }; }
  async listWindows() { return [this.window]; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return { hwnd: 5, pid: 90, exe: "chats" }; }
  async foreground() { return { ok: true, foreground: { hwnd: 5, pid: 90, exe: "chats" } }; }
  async snapshot() {
    this.seq++;
    this.ids.clear();
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = [{ ...base, id: "new", type: "Button", name: "New chat", rect: [10, 10, 100, 30] }];
    this.ids.set("new", () => { this.chats.push({ lines: [] }); this.at = this.chats.length - 1; });
    this.chats.forEach((c, i) => {
      if (c.lines.length === 0) return;
      nodes.push({ ...base, id: "c" + i, type: "ListItem", name: c.lines[0]!, rect: [10, 40 + i * 20, 100, 58 + i * 20] });
      this.ids.set("c" + i, () => (this.at = i));
    });
    this.chats[this.at]!.lines.forEach((l, i) => nodes.push({ ...base, id: "t" + i, type: "Text", name: l, rect: [200, 100 + i * 20, 900, 118 + i * 20] }));
    if (this.thinking) nodes.push({ ...base, id: "busy", type: "Text", name: "Researching 3 sources", rect: [200, 560, 600, 580] });
    nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, value: this.box, readOnly: false, rect: [200, 600, 800, 700] });
    nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    return { seq: this.seq, hwnd: 5, title: "Chats", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() { return this.box; }
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string) {
    // As the real drivers: a box that holds text is never overwritten.
    if (this.box !== "") throw new DesktopDriverError("NOT_EMPTY", "the message box already holds text; it was not overwritten");
    this.box = text;
    return { method: "value" as const, clipboardRestored: true };
  }
  async clear() { this.box = ""; return true; }
  async press(_w: DesktopWindow, keys: string) { if (keys === "ENTER" && this.box !== "") this.submit(); }
  async invoke(_w: DesktopWindow, _s: number, id: string) {
    if (id === "send") { if (this.box !== "") this.submit(); } else this.ids.get(id)?.();
    return id;
  }
  async expand() { return "x"; }
  private submit() {
    const message = this.box;
    this.box = "";
    const chat = this.chats[this.at]!;
    this.sentInto.push(this.at);
    chat.lines.push(...message.split("\n").filter((l) => l !== ""));
    this.thinking = true;
    const n = this.sentInto.length;
    setTimeout(() => {
      this.thinking = false;
      chat.lines.push(/exactly one word: PONG/i.test(message) ? "PONG" : "Here is answer number " + n + " from the app.");
    }, this.thinkingMs);
  }
  abort() {}
  close() {}
}

const setup = () => {
  const fake = new Chats();
  const manager = new DesktopManager({
    driver: fake,
    profiles: new ProfileStore(null),
    grants: { allowed: () => true, set: () => undefined },
    apps: () => [{ id: "chats", name: "Chats", exe: "chats.exe", installed: true, running: true, desktop: {}, path: "C:/fake/chats.exe" }],
    timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 6000, settleMs: 0 },
    onDemand: () => true,
  });
  return { fake, manager };
};
const ask = async (m: DesktopManager, text: string) => {
  const req: HarnessModelRequest = { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text }] }] };
  const out: Array<{ type: string; text?: string; error?: { detail: string } }> = [];
  for await (const e of m.stream("chats", req, new AbortController().signal)) out.push(e as never);
  return out;
};
const text = (events: Array<{ type: string; text?: string }>, type: string) => events.filter((e) => e.type === type).map((e) => e.text).join("");

describe("one chat per desktop app", () => {
  it("never types into the user's chat, reuses its own, finds it again and recreates it after deletion", async () => {
    const { fake, manager } = setup();
    const first = await ask(manager, "build me a small page about cats");
    expect(first.find((e) => e.type === "error")).toBeUndefined();
    expect(fake.chats[0]!.lines).toEqual(["My own private conversation about holidays"]);
    const ours = fake.at;
    expect(ours).not.toBe(0);

    const second = await ask(manager, "now add a footer to that page please");
    expect(text(second, "thinking-delta")).toContain("continuing the Harness-Studio chat");
    expect(fake.at).toBe(ours);

    // The user goes back to their own chat: ours is picked from the list again.
    fake.at = 0;
    await ask(manager, "and make the footer dark blue");
    expect(fake.at).toBe(ours);
    expect(fake.chats[0]!.lines).toHaveLength(1);

    // The user deletes our chat: a new one is made.
    fake.chats.splice(ours, 1);
    fake.at = 0;
    const again = await ask(manager, "build a contact form for the page");
    expect(text(again, "thinking-delta")).toContain("started a new chat");
    expect(fake.at).not.toBe(0);
    expect(fake.chats[0]!.lines).toHaveLength(1);
    expect(fake.sentInto).not.toContain(0);
  }, 60_000);

  it("says what the app is doing while it is still answering", async () => {
    const { fake, manager } = setup();
    await ask(manager, "warm up the chat for this test");
    fake.thinkingMs = 900;
    const events = await ask(manager, "think hard about the best layout");
    expect(text(events, "thinking-delta")).toContain("Researching 3 sources");
    expect(text(events, "text-delta")).toContain("Here is answer number");
  }, 60_000);

  it("says it is waiting when a prompt arrives while another run is using the screen", async () => {
    const { fake, manager } = setup();
    await ask(manager, "warm up the chat for this test");
    fake.thinkingMs = 700;
    const first = ask(manager, "build me a small page about wasps");
    // Let the first run take the screen before the second one asks for it.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const second = await ask(manager, "and give it a striped header");
    expect(text(second, "thinking-delta")).toContain("waiting for Chats's run to finish first");
    expect(text(await first, "text-delta")).toContain("Here is answer number");
  }, 60_000);

  it("says what happens while it is still connecting the app", async () => {    const { fake, manager } = setup();
    fake.thinkingMs = 900;
    const chatsBefore = fake.chats.length;
    const events = await ask(manager, "build me a small page about frogs");
    const said = text(events.slice(0, events.findIndex((e) => e.type === "answered-by")), "thinking-delta");
    // Connecting a fresh app for a prompt proves the message box is there and nothing more: it does not send a
    // test message (the prompt itself proves that), and it does not make a chat the prompt would then lose.
    expect(said).toContain("Chats: ready");
    expect(said).toContain("Chats: started a new chat for Harness-Studio");
    expect(fake.chats).toHaveLength(chatsBefore + 1);
    expect(said).toMatch(/Chats: Researching 3 sources[^\n]*\n[\s\S]*Chats: reply/);
  }, 60_000);

  it("stops at once when the app reports that its service wants payment", async () => {
    const { fake, manager } = setup();
    const real = fake.snapshot.bind(fake);
    fake.snapshot = async () => {
      const snap = await real();
      if (fake.sentInto.length === 0) return snap;
      const at: [number, number, number, number] = [200, 500, 900, 520];
      return { ...snap, nodes: [...snap.nodes, { id: "err", type: "Text", name: "unexpected status 402 Payment Required: " + "x".repeat(300), automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1, rect: at }] };
    };
    fake.thinkingMs = 5000;
    const started = Date.now();
    const events = await ask(manager, "build me a small page about owls");
    expect(events.find((e) => e.type === "error")?.error?.detail).toContain("402 Payment Required");
    expect(Date.now() - started).toBeLessThan(4000);
  }, 60_000);

  it("a dialog that covers the message box after sending is reported with what it says, and no further key is pressed", async () => {
    const { fake, manager } = setup();
    let covered = false;
    const keys: string[] = [];
    const real = fake.snapshot.bind(fake);
    fake.press = async (_w: DesktopWindow, key: string) => {
      keys.push(key);
      if (key === "ESCAPE") covered = false;
    };
    // The dialog opens as the message is sent (a sign-in or model prompt), not before it.
    const send = fake.invoke.bind(fake);
    fake.invoke = async (w: DesktopWindow, s: number, id: string) => {
      const r = await send(w, s, id);
      if (id === "send") covered = true;
      return r;
    };
    fake.snapshot = async () => {
      const snap = await real();
      if (!covered) return snap;
      const dialog: UiaNode = { id: "d", type: "Text", name: "Connect a provider to keep going", automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1, rect: [100, 100, 600, 130] };
      return { ...snap, nodes: [dialog] };
    };
    const events = await ask(manager, "build me a small page about bees");
    expect(events.find((e) => e.type === "error")?.error?.detail).toContain("Connect a provider to keep going");
    expect(keys).toEqual(["ESCAPE"]);
    expect(fake.box).toBe("");
  }, 60_000);

  it("removes a message of its own that never left, but never text of the user's", async () => {
    const { fake, manager } = setup();
    fake.box = "Reply with exactly one word: PONG";
    expect((await manager.connect("chats")).ok).toBe(true);
    const other = setup();
    other.fake.box = "a note the user is typing";
    expect((await other.manager.connect("chats")).ok).toBe(false);
    expect(other.fake.sentInto).toEqual([]);
  }, 60_000);

  it("starts its own chat with a control in a collapsed side bar, and leaves a long open chat alone when there is none", async () => {
    const { fake, manager } = setup();
    const real = fake.snapshot.bind(fake);
    fake.snapshot = async () => {
      const snap = await real();
      return { ...snap, nodes: snap.nodes.map((n) => (n.id === "new" ? { ...n, offscreen: true, rect: [-229, 10, -3, 30] as [number, number, number, number] } : n)) };
    };
    await ask(manager, "build me a small page about ants");
    expect(fake.sentInto).not.toContain(0);

    const long = setup();
    long.fake.chats[0]!.lines = Array.from({ length: 30 }, (_, i) => "the user's own message number " + i);
    const bare = long.fake.snapshot.bind(long.fake);
    long.fake.snapshot = async () => {
      const snap = await bare();
      return { ...snap, nodes: snap.nodes.filter((n) => n.id !== "new") };
    };
    const events = await ask(long.manager, "build me a small page about moths");
    expect(events.find((e) => e.type === "error")).toBeDefined();
    expect(long.fake.sentInto).toEqual([]);
  }, 60_000);

  it("uses the open chat when the app has no way to start one", async () => {
    const { fake } = setup();
    /** Same window, but the tree is empty: no control of any kind, not even a message box. */
    const plain = Object.assign(Object.create(Object.getPrototypeOf(fake)) as Chats, fake, {
      snapshot: async () => ({ ...(await Chats.prototype.snapshot.call(fake)), nodes: [] }),
    }) as DesktopDriver;
    expect((await ensureHarnessChat(plain, fake.window, null, { settleMs: 0 })).state).toBe("current");
  });

  it("remembers only the marker, so the same words in another chat never make it count as ours", async () => {
    const marker = newMarker("abc123");
    expect(chatMemory(marker).anchors).toEqual([marker]);
    const { fake } = setup();
    // A profile stored by an older version also listed pieces of a reply: the user's chat holds the same words.
    const old = { marker, anchors: [marker, "My own private conversation about holidays"] };
    expect((await ensureHarnessChat(fake, fake.window, old, { settleMs: 0 })).state).toBe("new");
  });

  it("the Connect test message and the first prompt share one chat, and every message carries the marker", async () => {
    const { fake, manager } = setup();
    expect((await manager.connect("chats")).ok).toBe(true);
    await ask(manager, "build me a small page about dogs");
    await ask(manager, "now add a footer to that page please");
    expect(new Set(fake.sentInto).size).toBe(1);
    expect(fake.sentInto).toHaveLength(3);
    expect(fake.chats).toHaveLength(2);
    expect(fake.chats[0]!.lines).toEqual(["My own private conversation about holidays"]);
    const marker = manager.profile("chats")!.chat!.marker;
    expect(fake.chats[1]!.lines.filter((l) => l === marker)).toHaveLength(3);
  }, 60_000);

  it("waits for a just-started app to draw its controls before choosing a chat", async () => {
    const { fake, manager } = setup();
    const real = fake.snapshot.bind(fake);
    let looks = 0;
    fake.snapshot = async () => {
      const snap = await real();
      return looks++ < 2 ? { ...snap, nodes: [] } : snap;
    };
    expect((await manager.connect("chats")).ok).toBe(true);
    expect(fake.sentInto).not.toContain(0);
  }, 60_000);

  it("sends nothing when its chat is gone and the app offers no way to start another", async () => {
    const { fake, manager } = setup();
    const first = await ask(manager, "build me a small page about birds");
    expect(first.find((e) => e.type === "error")).toBeUndefined();
    const sent = fake.sentInto.length;
    fake.chats.splice(1, 1);
    fake.at = 0;
    const real = fake.snapshot.bind(fake);
    fake.snapshot = async () => {
      const snap = await real();
      return { ...snap, nodes: snap.nodes.filter((n) => n.id !== "new") };
    };
    const events = await ask(manager, "now add a footer to that page please");
    const details = events.filter((e) => e.type === "error").map((e) => (e as { error?: { detail?: string } }).error?.detail ?? "");
    // The app offers no new-chat control and its open conversation is the user's own: the run must
    // say so instead of typing into it. (The exact wording may change; that it refuses must not.)
    expect(details.join(" ")).toMatch(/nothing was sent/i);
    expect(fake.sentInto).toHaveLength(sent);
  }, 60_000);
});

describe("activity", () => {
  const node = (name: string, type = "Text"): UiaNode => ({ id: name, type, name, automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1, rect: [0, 0, 10, 10] });
  it("reads the app's new status line, not old text or the prompt", () => {
    const activity = readActivity([node("Reading old history"), node("Thinking about layouts"), node("Searching for it was my request")], ["Reading old history"], "Searching for it was my request");
    expect(activity.status).toBe("Thinking about layouts");
    expect(describeActivity(activity, 0, 75_000)).toBe("Thinking about layouts (1 min 15 s)");
    expect(describeActivity({ status: null, busy: false }, 40, 2000)).toBe("writing the answer (40 characters so far) (2 s)");
  });
});
