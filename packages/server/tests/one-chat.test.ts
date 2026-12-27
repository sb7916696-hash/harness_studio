/**
 * One chat per project in every app: used again by every session and after a restart, and a new one only when it is gone. The stand-in
 * has tabs as OpenCode has them: every tab "Untitled", each with a fixed id that changes once when a draft gets its first message.
 */
import { describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { contentLines } from "../src/router/desktop/heuristics.js";

interface Tab { id: string; name: string; lines: string[] }

class Tabs implements DesktopDriver {
  tabs: Tab[] = [{ id: "t-ses_user", name: "Untitled session", lines: ["my own question about taxes", "a long answer", "another line", "one more"] }];
  open = 0;
  made = 0;
  box = "";
  seq = 0;
  sent: Array<{ tab: string; text: string }> = [];
  /** The app sends nothing back. */
  dead = false;
  answer = "Forty-two.";
  /** What an empty chat shows. */
  greeting = ["What would you like to do?"];
  title: string | null = null;
  /** The page's own title, where the app shows one. */
  page: (() => string) | null = null;
  window = { hwnd: 77, pid: 70, title: "App", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\apps\\app.exe", version: "1.0" } as DesktopWindow;
  supported() { return { ok: true } as const; }
  async listWindows() { return [this.window]; }
  async listAll() { return [this.window]; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return { hwnd: 5, pid: 50, exe: "browser" }; }
  async foreground() { return { ok: true, foreground: { hwnd: 77, pid: 70, exe: "app" } }; }
  async snapshot() {
    this.seq++;
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const tab = this.tabs[this.open]!;
    const nodes: UiaNode[] = this.tabs.map((t, i) => ({ ...base, id: "tab" + i, automationId: t.id, type: "TabItem", name: t.name, selected: i === this.open, rect: [i * 40, 10, i * 40 + 35, 40] }));
    if (this.page !== null) nodes.push({ ...base, id: "doc", type: "Document", name: this.page(), depth: 0, rect: [0, 0, 1000, 800] });
    nodes.push({ ...base, id: "plus", automationId: "new", type: "Button", name: "New session", rect: [950, 10, 980, 40] });
    (tab.lines.length > 0 ? tab.lines : this.greeting).forEach((l, i) => nodes.push({ ...base, id: "l" + i, type: "Text", name: l, rect: [10, 60 + i * 15, 900, 74 + i * 15] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Prompt", focusable: true, value: this.box, readOnly: false, rect: [10, 700, 800, 760] });
    nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 720, 880, 760] });
    return { seq: this.seq, hwnd: 77, title: "App", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() { return this.box; }
  async insert(_w: DesktopWindow, _s: number, _i: string, text: string) { this.box = text; return { method: "value" as const, clipboardRestored: true }; }
  async clear() { this.box = ""; return true; }
  async press(_w: DesktopWindow, keys: string) { if (keys === "ENTER") this.submit(); }
  async invoke(_w: DesktopWindow, _s: number, id: string) {
    if (id === "plus") { this.tabs.push({ id: "t-draft_" + ++this.made, name: "Untitled session", lines: [] }); this.open = this.tabs.length - 1; }
    else if (id.startsWith("tab")) this.open = Number(id.slice(3));
    else if (id === "send") this.submit();
    return id;
  }
  async expand() { return "x"; }
  private submit() {
    if (this.box === "" || this.dead) return;
    const tab = this.tabs[this.open]!;
    this.sent.push({ tab: tab.id, text: this.box });
    tab.id = tab.id.replace("draft", "ses");
    tab.lines.push(...this.box.split("\n").slice(0, 3));
    if (this.title !== null) tab.name = this.title;
    this.box = "";
    setTimeout(() => tab.lines.push(this.answer), 30);
  }
  abort() {}
  close() {}
}

function manager(fake: Tabs, profiles: ProfileStore) {
  const desktop = { transport: "uia" } as never;
  return new DesktopManager({
    driver: fake, profiles, grants: { allowed: () => true, set: () => undefined, consent: () => true },
    apps: () => [{ id: "app", name: "App", exe: "app.exe", installed: true, running: true, desktop, path: "C:\\apps\\app.exe" }],
    timing: { pollMs: 10, quietMs: 60, replyTimeoutMs: 700, settleMs: 5 }, onDemand: () => true,
  });
}
let n = 0;
async function ask(m: DesktopManager, project: string, conversation = "session-" + ++n) {
  const req = { model: "x", system: "", tools: [], messages: [{ id: "m" + ++n, role: "user", blocks: [{ kind: "text", text: "What is six times seven?" }] }] } as unknown as HarnessModelRequest;
  const out: Array<Record<string, unknown>> = [];
  for await (const e of m.stream("app", req, new AbortController().signal, { named: true, project, conversation })) out.push(e as never);
  return { text: out.filter((e) => e["type"] === "text-delta").map((e) => e["text"]).join(""), error: (out.find((e) => e["type"] === "error") as { error: { detail: string } } | undefined)?.error.detail };
}

describe("one chat per project in an app", () => {
  it("is used again by every session, and after a restart of both", async () => {
    const fake = new Tabs();
    const profiles = new ProfileStore(null);
    for (let i = 0; i < 3; i++) expect((await ask(manager(fake, profiles), "C:\\work\\shop")).text).toContain("Forty-two");
    // The app comes back on the user's own chat.
    fake.open = 0;
    expect((await ask(manager(fake, profiles), "C:\\work\\shop\\")).error).toBeUndefined();
    expect(fake.made).toBe(1);
    expect(new Set(fake.sent.map((s) => s.tab.replace("draft", "ses")))).toEqual(new Set(["t-ses_1"]));
    expect(fake.tabs[0]!.lines).toHaveLength(4);
    // Later sessions are told that the earlier work above is not theirs; the first one is not.
    expect(fake.sent.map((s) => /This is a new task/.test(s.text))).toEqual([false, true, true, true]);
  }, 60_000);

  it("gives another project a chat of its own, and goes back to the first one's", async () => {
    const fake = new Tabs();
    const m = manager(fake, new ProfileStore(null));
    for (const p of ["C:\\a", "C:\\b", "C:\\a", "C:\\b"]) expect((await ask(m, p)).error).toBeUndefined();
    expect(fake.made).toBe(2);
    expect(fake.sent.map((s) => s.tab.replace(/\D/g, ""))).toEqual(["1", "2", "1", "2"]);
  }, 60_000);

  it("makes a new one when it was closed", async () => {
    const fake = new Tabs();
    const m = manager(fake, new ProfileStore(null));
    await ask(m, "C:\\a");
    fake.tabs.splice(1, 1);
    fake.open = 0;
    expect((await ask(m, "C:\\a")).error).toBeUndefined();
    expect(fake.made).toBe(2);
    expect(fake.tabs[0]!.lines).toHaveLength(4);
  }, 60_000);

  it("leaves no empty tabs behind when prompts fail", async () => {
    const fake = new Tabs();
    fake.dead = true;
    const profiles = new ProfileStore(null);
    for (let i = 0; i < 3; i++) { expect((await ask(manager(fake, profiles), "C:\\a")).error).toBeDefined(); fake.open = 0; fake.box = ""; }
    expect(fake.made).toBe(1);
    fake.dead = false;
    expect((await ask(manager(fake, profiles), "C:\\a")).text).toContain("Forty-two");
    expect(fake.made).toBe(1);
  }, 90_000);

  it("is found by the name the app gave it, where entries have no id", async () => {
    const fake = new Tabs();
    const profiles = new ProfileStore(null);
    fake.title = "Six times seven";
    const plain = fake.snapshot.bind(fake);
    fake.snapshot = async () => { const s = await plain(); return { ...s, nodes: s.nodes.map((x) => ({ ...x, automationId: "" })) }; };
    await ask(manager(fake, profiles), "C:\\a");
    // Another chat of the user's has the same name: the marker tells them apart.
    fake.tabs.unshift({ id: "u2", name: "Six times seven", lines: ["the user's", "own", "chat"] });
    fake.open = 1;
    expect((await ask(manager(fake, profiles), "C:\\a")).error).toBeUndefined();
    expect(fake.made).toBe(1);
    expect(fake.tabs[0]!.lines).toHaveLength(3);
  }, 60_000);

  it("knows a new chat by the page's title when its start page is full of other text", async () => {
    const fake = new Tabs();
    fake.greeting = ["Pinned", "Recents", "19 runs, 17 unread", "Back at it", "Project or folder", "Model", "Recent artifacts", "Docs", "Docs", "Dec 23", "Slides", "Dec 21", "Beta", "Updates"];
    fake.page = () => (fake.tabs[fake.open]!.lines.length === 0 ? "New session - App" : "Taxes - App");
    const r = await ask(manager(fake, new ProfileStore(null)), "C:\\a");
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("Forty-two");
    // The same text with no such title is taken for a chat of the user's, and nothing is typed.
    const other = new Tabs();
    other.greeting = fake.greeting;
    expect((await ask(manager(other, new ProfileStore(null)), "C:\\a")).error).toMatch(/own conversation/);
    expect(other.sent).toEqual([]);
  }, 60_000);
});

describe("the text of a chat", () => {
  it("holds an answer so short that it ends before the message box begins", () => {
    // Claude Desktop in a window of 1281 x 798: the attach button is left of the box, the list of chats in its own column.
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const node = (type: string, name: string, rect: [number, number, number, number]): UiaNode => ({ ...base, id: name, type, name, rect });
    const nodes = [
      node("Button", "Minimize", [1076, 0, 1144, 66]), node("Text", "Pinned", [27, 411, 409, 441]),
      node("Text", "What is six times seven?", [677, 169, 1200, 200]), node("Text", "Message collapsed", [493, 240, 700, 262]), node("Text", "42", [493, 279, 518, 309]),
      { ...node("Edit", "Write your prompt to Claude", [529, 689, 1128, 721]), focusable: true, readOnly: false, value: "" },
      node("Button", "Add files", [475, 684, 518, 726]), node("Button", "Dictate", [1140, 684, 1182, 726]), node("Button", "Mode", [1170, 750, 1236, 798]),
    ];
    expect(contentLines(nodes)).toEqual(["What is six times seven?", "42"]);
  });
});
