/** One reused chat per desktop app and live activity while it answers. In-memory chat window (mock). */
import type { HarnessModelRequest } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { describeActivity, readActivity } from "../src/router/desktop/activity.js";
import { chatMemory, ensureHarnessChat, newMarker } from "../src/router/desktop/harness-chat.js";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";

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
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string) { this.box = text; return { method: "value" as const, clipboardRestored: true }; }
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
    expect(text(second, "thinking-delta")).toContain("continuing the UNIVERSAL-HARNESS chat");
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

  it("uses the open chat when the app has no way to start one", async () => {
    const { fake } = setup();
    const plain = { ...fake, snapshot: async () => ({ ...(await fake.snapshot()), nodes: [] }) } as unknown as DesktopDriver;
    expect((await ensureHarnessChat(plain, fake.window, null, { settleMs: 0 })).state).toBe("current");
  });

  it("remembers pieces long enough to tell chats apart", () => {
    const marker = newMarker("abc123");
    const memory = chatMemory(marker, marker + "\nplease add a footer to the page\nok", "ok\nThe footer is now in place.");
    expect(memory.anchors).toContain(marker);
    expect(memory.anchors).not.toContain("ok");
  });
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
