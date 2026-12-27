/**
 * An app that holds more than a chat (Claude Desktop: Claude | Code) is used in its normal chat only, and only after the user switched it
 * on. The stand-in keeps the coding session's box apart from the chat's, so a message in the wrong place would show.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { DesktopDriverError, DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { openUsersApp } from "../src/router/desktop/index.js";
import { DesktopOperator } from "../src/router/desktop/operate.js";
import { placeOf } from "../src/router/desktop/chat-only.js";
import { APP_REGISTRY } from "../src/desktop-scan.js";
import { RouterSettings } from "../src/router/index.js";
import { SettingsController } from "../src/settings.js";
import { freshDir, makeTestApp, type TestApp } from "./helpers.js";

const desktop = APP_REGISTRY.find((a) => a.id === "claude")!.desktop!;
const rule = desktop.chatOnly!;

class TwoPlaces implements DesktopDriver {
  place: "Claude" | "Code" = "Code";
  /** Whether the row with the switch shows. */
  row = true;
  /** The row is in a side bar, hidden in a small window. */
  bar: "none" | "hidden" | "shown" = "none";
  /** Whether there is a Send button. */
  button = true;
  /** What the app adds to the name of the Code switch while the chat shows. */
  state = "";
  /** What pressing the chat's switch does. */
  switches = true;
  front = { hwnd: 5, pid: 50, exe: "browser" };
  pressed: string[] = [];
  typedIn: string[] = [];
  chat: string[] = ["Good evening"];
  box = "";
  seq = 0;
  /** Called on every look, to play the user. */
  onLook: () => void = () => undefined;
  onType: () => void = () => undefined;
  window: DesktopWindow = { hwnd: 77, pid: 70, title: "Claude", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\apps\\claude.exe", version: "1.0" } as DesktopWindow;
  supported() { return { ok: true } as const; }
  async listWindows() { return [this.window]; }
  async listAll() { return [this.window]; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { return this.front; }
  async foreground() { return { ok: true, foreground: this.front }; }
  async snapshot() {
    this.onLook();
    this.seq++;
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = [];
    if (this.bar !== "none") nodes.push({ ...base, id: "bar", type: "Button", name: this.bar === "hidden" ? "Show sidebar" : "Hide sidebar", rect: [66, 12, 108, 54] });
    if (this.row && this.bar !== "hidden") for (const [i, name] of ["Claude", "Code"].entries()) nodes.push({ ...base, id: name, type: "RadioButton", name: name === "Code" && this.place === "Claude" ? name + this.state : name, selected: this.place === name, rect: [300 + i * 50, 10, 350 + i * 50, 40] });
    if (this.place === "Code") {
      nodes.push({ ...base, id: "allow", type: "Button", name: "Allow once", rect: [10, 500, 90, 530] }, { ...base, id: "t", type: "Text", name: "Claude wants to run: rm -r build", rect: [10, 450, 900, 470] });
    } else this.chat.forEach((l, i) => nodes.push({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
    nodes.push({ ...base, id: "in", type: "Edit", name: "Prompt", focusable: true, value: this.box, readOnly: false, rect: [10, 600, 800, 700] });
    if (this.button) nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    return { seq: this.seq, hwnd: 77, title: "Claude", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() { return this.box; }
  async insert(_w: DesktopWindow, _s: number, _i: string, text: string) { this.typedIn.push(this.place); this.box = text; this.onType(); return { method: "value" as const, clipboardRestored: true }; }
  async clear() { this.box = ""; return true; }
  async press(_w: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }) {
    // As the real driver: a control of an earlier look is refused.
    if (focus !== undefined && focus.snapshot !== this.seq) throw new DesktopDriverError("STALE", "the window was read again since; take a new snapshot first");
    this.pressed.push(this.place + ":" + keys); if (keys === "ENTER") this.submit();
  }
  async invoke(_w: DesktopWindow, _s: number, id: string) {
    this.pressed.push(this.place + ":" + id);
    if (id === "Claude" && this.switches) this.place = "Claude";
    if (id === "Code") this.place = "Code";
    if (id === "bar") this.bar = this.bar === "hidden" ? "shown" : "hidden";
    if (id === "send") this.submit();
    return id;
  }
  async expand() { return "x"; }
  private submit() {
    const m = this.box;
    if (m === "") return;
    this.box = "";
    this.chat.push(...m.split("\n"));
    setTimeout(() => this.chat.push(/PONG/.test(m) ? "PONG" : "Forty-two."), 40);
  }
  abort() {}
  close() {}
}

function setup(fake: TwoPlaces, opts: { on?: boolean; chain?: Array<{ pid: number; exe: string }>; closed?: number[] } = {}) {
  const manager = new DesktopManager({
    driver: fake, profiles: new ProfileStore(null), grants: { allowed: () => opts.on !== false, set: () => undefined, consent: () => true },
    apps: () => [{ id: "claude", name: "Claude Desktop", exe: "claude.exe", installed: true, running: true, desktop, path: "C:\\apps\\claude.exe" }],
    timing: { pollMs: 20, quietMs: 100, replyTimeoutMs: 3000, settleMs: 5 }, onDemand: () => true,
    closeStarted: (pid) => void opts.closed?.push(pid),
    ...(opts.chain !== undefined ? { hostChain: async () => opts.chain! } : {}),
  });
  return manager;
}
const req = (text: string) => ({ model: "x", system: "", tools: [], messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text }] }] }) as unknown as HarnessModelRequest;
async function ask(manager: DesktopManager, text = "What is six times seven?") {
  const out: Array<Record<string, unknown>> = [];
  for await (const e of manager.stream("claude", req(text), new AbortController().signal, { named: true })) out.push(e as never);
  return { text: out.filter((e) => e["type"] === "text-delta").map((e) => e["text"]).join(""), error: (out.find((e) => e["type"] === "error") as { error: { detail: string } } | undefined)?.error.detail };
}

const testApps: TestApp[] = [];
afterAll(async () => { for (const a of testApps) await a.app.close(); });

describe("an app with a chat and coding sessions", () => {
  it("opens a hidden side bar to find the switch, and hides it again", async () => {
    const fake = new TwoPlaces();
    fake.bar = "hidden";
    const r = await ask(setup(fake));
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("Forty-two");
    expect([fake.bar, fake.place]).toEqual(["hidden", "Code"]);
  }, 30_000);

  it("knows the switch when the app adds its state to the name", async () => {
    for (const state of [", awaiting your input", " (2)", ", running"]) {
      const fake = new TwoPlaces();
      fake.state = state;
      const r = await ask(setup(fake));
      expect(r.error).toBeUndefined();
      expect(r.text).toContain("Forty-two");
      expect(new Set(fake.typedIn)).toEqual(new Set(["Claude"]));
      expect(fake.place).toBe("Code");
    }
    // Another word after the name is another control: nothing is typed then.
    const other = new TwoPlaces();
    other.state = " review";
    expect((await ask(setup(other))).error).toMatch(/could not be found or opened/);
    expect(other.typedIn).toEqual([]);
  }, 60_000);

  it("answers in the normal chat, presses nothing in Code, and puts Code back", async () => {
    const fake = new TwoPlaces();
    const closed: number[] = [];
    const r = await ask(setup(fake, { closed }));
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("Forty-two");
    expect(new Set(fake.typedIn)).toEqual(new Set(["Claude"]));
    expect(new Set(fake.pressed.filter((p) => p.startsWith("Code:")))).toEqual(new Set(["Code:Claude"]));
    expect(fake.place).toBe("Code");
    expect(closed).toEqual([]);
  }, 30_000);

  it("types nothing when the chat cannot be reached, or the switch does not show", async () => {
    for (const change of [{ switches: false }, { row: false }]) {
      const fake = Object.assign(new TwoPlaces(), change);
      expect((await ask(setup(fake))).error).toMatch(/normal chat could not be found/);
      expect(fake.typedIn).toEqual([]);
      expect(fake.pressed.filter((p) => p !== "Code:Claude")).toEqual([]);
    }
  }, 30_000);

  it("leaves the app alone while the user is in it", async () => {
    const fake = new TwoPlaces();
    fake.front = { hwnd: 77, pid: 70, exe: "claude" };
    expect((await ask(setup(fake))).error).toMatch(/you are using Claude Desktop right now/);
    expect(fake.pressed).toEqual([]);
    expect(fake.typedIn).toEqual([]);
  });

  it("stops when the user goes back to Code in the middle, whichever way it sends", async () => {
    for (const button of [true, false]) {
      const fake = new TwoPlaces();
      fake.button = button;
      // The worst moment: the message is in the box and not sent yet. A key would go to the box of the coding session.
      fake.onType = () => { fake.place = "Code"; fake.switches = false; };
      expect((await ask(setup(fake))).error).toMatch(/normal chat/);
      expect(fake.typedIn).not.toContain("Code");
      expect(fake.pressed.filter((p) => p.startsWith("Code:") && p !== "Code:Claude")).toEqual([]);
      expect(fake.place).toBe("Code");
    }
  }, 30_000);

  it("sends with the Enter key where there is no button", async () => {
    const fake = new TwoPlaces();
    fake.button = false;
    expect((await ask(setup(fake))).text).toContain("Forty-two");
    expect(fake.pressed).toContain("Claude:ENTER");
  }, 30_000);

  it("is refused while it is off, and when it is what runs Harness-Studio", async () => {
    const off = new TwoPlaces();
    expect((await ask(setup(off, { on: false }))).error).toMatch(/switched off/);
    const host = new TwoPlaces();
    expect((await ask(setup(host, { chain: [{ pid: 70, exe: "claude.exe" }] }))).error).toMatch(/process chain that runs Harness-Studio/);
    expect([...off.pressed, ...host.pressed, ...off.typedIn, ...host.typedIn]).toEqual([]);
  });

  it("is not connected at start-up, and an agent cannot press things in its window", async () => {
    const fake = new TwoPlaces();
    const manager = setup(fake);
    expect(await manager.connectRunning()).toEqual([]);
    const operator = new DesktopOperator(manager);
    await expect(operator.look("77")).rejects.toThrow(/only its chat is used/);
    expect((await operator.list()).windows).toEqual([]);
    expect(fake.pressed).toEqual([]);
  });

  it("takes only a switch in one row for the choice of place", () => {
    const n = (name: string, y: number, selected: boolean) => ({ id: name, type: "TabItem", name, selected, rect: [0, y, 10, y + 10] }) as unknown as UiaNode;
    expect(placeOf([n("Claude", 0, true), n("Code", 0, false)], rule)?.inChat).toBe(true);
    expect(placeOf([n("Chat", 0, false), n("Cowork", 0, true)], rule)?.inChat).toBe(false);
    expect(placeOf([n("Claude", 0, true), n("Code", 300, false)], rule)).toBeNull();
  });

  it("is opened as its icon does: no debugging port, not remembered, below the user's window", async () => {
    const fake = new TwoPlaces() as TwoPlaces & { hideWindows: DesktopDriver["hideWindows"] };
    const behind: unknown[] = [];
    fake.hideWindows = async (pids, restore, o) => { behind.push([pids, restore, o]); return { hidden: 1 }; };
    let args: string[] = [];
    const child = { pid: 9, on: () => child, unref: () => undefined };
    const r = await openUsersApp(fake, "C:\\apps\\claude.exe", ((_f: string, a: string[]) => { args = a; return child; }) as never, { pollMs: 1 });
    expect(r).toEqual({ ok: true, status: "launched", reason: expect.any(String) });
    expect(args.join(" ")).not.toMatch(/debug|port/);
    expect(behind[0]).toEqual([[70], 5, { behind: true }]);
  });
});

describe("switching it on", () => {
  const at = (dir: string) => new RouterSettings(new SettingsController({ workspaceRoot: dir, userHome: dir, isProjectTrusted: () => false, log: () => undefined }));
  it("waits for the user's own switch, which also lifts the built-in never-use words for this app only", () => {
    const dir = freshDir();
    const rs = at(dir);
    expect(rs.desktopAllowed("claude")).toBe(false);
    expect(rs.desktopAllowed("chatgpt")).toBe(true);
    expect(rs.chosenOverDefaultBlock("window", "claude")).toBe(false);
    rs.setDesktopAllowed("claude", true);
    expect(at(dir).desktopAllowed("claude")).toBe(true);
    expect(at(dir).chosenOverDefaultBlock("window", "claude")).toBe(true);
    // A list the user wrote always counts.
    rs.setBlockedModels(["claude"]);
    expect(rs.chosenOverDefaultBlock("window", "claude")).toBe(false);
  });

  it("offers the app to the router, while other Claude models stay left out", async () => {
    const t = makeTestApp();
    testApps.push(t);
    const window = (id: string, name: string) => ({ id, name });
    t.ctx.modelRouter.blocked = /(?<![a-z])(?:claude|opus)(?![a-z])/i;
    t.ctx.modelRouter.setDesktop({
      isReady: () => true, isOpenable: () => false, readyApps: () => [window("claude", "Claude Desktop"), window("other", "Claude Opus window")], openableApps: () => [], choosableApps: () => [], visibleApps: async () => new Set(), view: () => [], setNextTitle: () => undefined,
    } as never);
    t.ctx.routerSettings.setDesktopAllowed("claude", true);
    t.ctx.routerSettings.setDesktopAllowed("other", true);
    t.ctx.modelRouter.chosenApp = () => false;
    const keys = async () => (await t.ctx.modelRouter.rank("medium")).map((c) => c.key);
    expect(await keys()).not.toContain("claude/chat");
    t.ctx.modelRouter.chosenApp = (kind, id) => kind === "window" && id === "claude";
    const now = await keys();
    expect(now).toContain("claude/chat");
    expect(now).not.toContain("other/chat");
  });
});
