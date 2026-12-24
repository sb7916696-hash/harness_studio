/** A chat app's model picker: every model is listed for the router, and a chosen one is selected before the prompt (MOCK window). */
import type { HarnessModelRequest } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { findPicker } from "../src/router/desktop/desktop-control.js";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";

/** A chat window with a model dropdown: two models at the top, one more behind "More models", one locked. */
class Picker implements DesktopDriver {
  model = "GPT-5";
  open = false;
  more = false;
  lines: string[] = [];
  box = "";
  seq = 1;
  /** The names of the two models at the top, and those the app itself then refuses. */
  top = ["GPT-5", "GPT-5 mini"];
  refuses = new Set<string>();
  /** The model that was selected when each message left. */
  sentWith: string[] = [];
  private ids = new Map<string, () => void>();
  window: DesktopWindow = { hwnd: 5, pid: 90, title: "Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:/fake/chat.exe", version: "1" };
  supported() { return { ok: true as const }; }
  async listWindows() { return [this.window]; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return { hwnd: 5, pid: 90, exe: "chat" }; }
  async foreground() { return { ok: true, foreground: { hwnd: 5, pid: 90, exe: "chat" } }; }
  async snapshot() {
    this.seq++;
    this.ids.clear();
    const base = { automationId: "", className: "", focusable: true, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = [{ ...base, id: "new", type: "Button", name: "New chat", rect: [10, 10, 100, 30] }];
    this.ids.set("new", () => { this.lines = []; });
    nodes.push({ ...base, id: "pick", type: "Button", name: "Model: " + this.model, expanded: this.open, rect: [200, 10, 320, 30] });
    this.ids.set("pick", () => { this.open = !this.open; this.more = false; });
    const option = (id: string, name: string, y: number, extra: Partial<UiaNode> = {}) => {
      nodes.push({ ...base, id, type: "MenuItem", name, rect: [200, y, 400, y + 18], ...extra });
      this.ids.set(id, () => { this.model = name; this.open = false; this.more = false; });
    };
    if (this.open) {
      option("m1", this.top[0]!, 40, { selected: this.model === this.top[0] });
      option("m2", this.top[1]!, 60, { selected: this.model === this.top[1] });
      option("m3", "GPT-5 Pro", 80, { enabled: false });
      nodes.push({ ...base, id: "sub", type: "MenuItem", name: "More models", expanded: this.more, rect: [200, 100, 400, 118] });
      this.ids.set("sub", () => { this.more = true; });
      if (this.more) option("m4", "o3", 120, { selected: this.model === "o3" });
    }
    this.lines.forEach((l, i) => nodes.push({ ...base, id: "t" + i, type: "Text", name: l, focusable: false, rect: [200, 200 + i * 20, 900, 218 + i * 20] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", value: this.box, readOnly: false, rect: [200, 600, 800, 700] });
    return { seq: this.seq, hwnd: 5, title: "Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() { return this.box; }
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string) { this.box = text; return { method: "value" as const, clipboardRestored: true }; }
  async clear() { this.box = ""; return true; }
  async press(_w: DesktopWindow, keys: string) {
    if (keys === "ESCAPE") { this.open = false; this.more = false; return; }
    if (keys !== "ENTER" || this.box === "") return;
    const message = this.box;
    this.box = "";
    this.sentWith.push(this.model);
    this.lines.push(...message.split("\n").filter((l) => l !== ""));
    setTimeout(() => this.lines.push(/exactly one word: PONG/i.test(message) ? "PONG" : this.refuses.has(this.model) ? "Your Organization is currently paused. Please check your account balance." : "The answer from " + this.model + "."), 30);
  }
  async invoke(_w: DesktopWindow, _s: number, id: string) { this.ids.get(id)?.(); return id; }
  async expand(_w: DesktopWindow, _s: number, id: string) { this.ids.get(id)?.(); return id; }
  abort() {}
  close() {}
}

const req: HarnessModelRequest = { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "say something about cats" }] }] };
const setup = () => {
  const fake = new Picker();
  const manager = new DesktopManager({
    driver: fake,
    profiles: new ProfileStore(null),
    grants: { allowed: () => true, set: () => undefined },
    apps: () => [{ id: "chat", name: "Chat", exe: "chat.exe", installed: true, running: true, desktop: {}, path: "C:/fake/chat.exe" }],
    timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 6000, settleMs: 0 },
    onDemand: () => true,
  });
  return { fake, manager };
};
const ask = async (m: DesktopManager, opts: { model?: string }) => {
  const out: Array<{ type: string; text?: string; modelId?: string | null }> = [];
  for await (const e of m.stream("chat", req, new AbortController().signal, opts)) out.push(e as never);
  return out;
};

describe("the model picker of a chat app", () => {
  it("Connect lists every usable model for the router, and the chosen one is selected before the prompt is sent", async () => {
    const { fake, manager } = setup();
    expect((await manager.connect("chat")).ok).toBe(true);
    expect(manager.readyApps()[0]!.models?.map((m) => m.id)).toEqual(["GPT-5", "GPT-5 mini", "o3"]);
    expect(fake.open).toBe(false);

    const events = await ask(manager, { model: "o3" });
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(fake.sentWith.at(-1)).toBe("o3");
    expect(events.find((e) => e.type === "answered-by")!.modelId).toBe("o3");
    expect(events.filter((e) => e.type === "text-delta").map((e) => e.text).join("")).toContain("The answer from o3.");
  }, 60_000);

  it("a locked model is not chosen: the prompt goes to the app's own and says so", async () => {
    const { fake, manager } = setup();
    await manager.connect("chat");
    const events = await ask(manager, { model: "GPT-5 Pro" });
    expect(fake.sentWith.at(-1)).toBe("GPT-5");
    expect(events.find((e) => e.type === "answered-by")!.modelId).toBeNull();
    expect(events.filter((e) => e.type === "thinking-delta").map((e) => e.text).join("")).toContain("could not choose GPT-5 Pro");
  }, 60_000);

  it("a model the app cannot use is replaced by a free one, and not tried again on the next prompt", async () => {
    const { fake, manager } = setup();
    await manager.connect("chat");
    Object.assign(fake, { top: ["GLM 5.3 Flash", "Big Pickle Free"], model: "GLM 5.3 Flash", refuses: new Set(["GLM 5.3 Flash"]) });
    const said = (events: Awaited<ReturnType<typeof ask>>, type: string) => events.filter((e) => e.type === type).map((e) => e.text).join("");
    const first = await ask(manager, {});
    expect(said(first, "text-delta")).toContain("The answer from Big Pickle Free.");
    expect(said(first, "thinking-delta")).toContain("could not use GLM 5.3 Flash: switched to Big Pickle Free");
    expect(fake.sentWith.slice(-2)).toEqual(["GLM 5.3 Flash", "Big Pickle Free"]);
    // The app opens the next chat with its own choice again: it is left before anything is sent.
    fake.model = "GLM 5.3 Flash";
    const second = await ask(manager, {});
    expect(said(second, "text-delta")).toContain("The answer from Big Pickle Free.");
    expect(fake.sentWith).toHaveLength(fake.sentWith.lastIndexOf("GLM 5.3 Flash") + 3);
  }, 60_000);

  it("where no other model is free, the app's refusal is said and nothing paid is chosen", async () => {
    const { fake, manager } = setup();
    await manager.connect("chat");
    Object.assign(fake, { top: ["GLM 5.3 Flash", "GPT-6 Plus $5"], model: "GLM 5.3 Flash", refuses: new Set(["GLM 5.3 Flash"]) });
    const events = await ask(manager, {});
    expect(JSON.stringify(events)).toContain("no other free model could be found");
    expect(fake.model).toBe("GLM 5.3 Flash");
  }, 60_000);

  it("a 'model variant' dropdown is the effort control, the button naming the model is the picker", () => {
    const node = (name: string, x: number, extra: Partial<UiaNode> = {}): UiaNode => ({ id: name, type: "Button", name, automationId: "", className: "", focusable: true, enabled: true, offscreen: false, depth: 1, rect: [x, 422, x + 90, 450], ...extra });
    const nodes = [{ ...node("Prompt", 200), type: "Edit", rect: [200, 370, 900, 414] as [number, number, number, number], readOnly: false }, node("DeepSeek V4.1 Flash Free", 310), node("Choose model variant", 513, { expanded: false })];
    const win = { hwnd: 5, pid: 1, title: "", className: "", rect: [0, 0, 1000, 800] as [number, number, number, number], visible: true, exePath: "x", version: "" };
    expect(findPicker(nodes, undefined, win, "model")?.name).toBe("DeepSeek V4.1 Flash Free");
    expect(findPicker(nodes, undefined, win, "effort")?.name).toBe("Choose model variant");
  });

  it("a chat in the history list whose title reads like a model is never taken for the picker", () => {
    const link: UiaNode = { id: "h", type: "Hyperlink", name: "Try the max plan", automationId: "", className: "", focusable: true, enabled: true, offscreen: false, depth: 1, rect: [10, 40, 200, 60] };
    expect(findPicker([link], undefined, { hwnd: 5, pid: 1, title: "", className: "", rect: [0, 0, 1000, 800], visible: true, exePath: "x", version: "" }, "model")).toBeNull();
  });
});
