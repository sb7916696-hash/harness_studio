/**
 * The universal human-like last resort (router/desktop/human-like.ts) against an in-memory fixture chat window behind a fake DesktopDriver.
 * Class: mock / local fixture. No real window, no real AI app, no real clipboard or focus is touched. This proves the control flow, the mode
 * honesty (background vs brief-foreground), the failure causes and the guards; it is NOT proof that any real AI desktop app answers.
 */
import { describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { humanLikeAsk } from "../src/router/desktop/human-like.js";
import { planDesktop } from "../src/connectors/index.js";
import type { DesktopEvidence } from "../src/connectors/index.js";

interface Opts {
  noInput?: boolean;
  noSendButton?: boolean;
  /** Send does nothing at all. */
  deaf?: boolean;
  /** Accepts the message but never answers. */
  mute?: boolean;
  /** An empty accessibility tree. */
  opaque?: boolean;
  /** Invoking Send moves the foreground to the app (an app that steals focus). */
  stealsFocus?: boolean;
}

class Chat implements DesktopDriver {
  calls: string[] = [];
  lines = ["How can I help today?"];
  box = "";
  fg = { hwnd: 555, pid: 4444, exe: "editor" };
  seq = 1;
  window: DesktopWindow = { hwnd: 777, pid: 9001, title: "Fixture Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\fixture\\fixturechat.exe", version: "1" };
  other: DesktopWindow = { hwnd: 555, pid: 4444, title: "Editor", className: "Y", rect: [0, 0, 500, 500], visible: true, exePath: "C:\\x\\editor.exe", version: "1" };
  constructor(readonly o: Opts = {}) {}
  supported() {
    return { ok: true as const };
  }
  async listWindows(t: { exe?: string; pids?: number[] }) {
    this.calls.push("listWindows");
    return t.pids?.includes(4444) === true ? [this.other] : [this.window];
  }
  async ancestors() {
    return [{ pid: 1, exe: "node.exe" }];
  }
  async foregroundInfo() {
    return this.fg;
  }
  async foreground(w: DesktopWindow) {
    this.calls.push("foreground " + w.hwnd);
    this.fg = w.hwnd === 777 ? { hwnd: 777, pid: 9001, exe: "fixturechat" } : { hwnd: 555, pid: 4444, exe: "editor" };
    return { ok: true, foreground: this.fg };
  }
  async snapshot() {
    this.calls.push("snapshot");
    this.seq++;
    const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
    const nodes: UiaNode[] = [];
    if (!this.o.opaque) {
      this.lines.forEach((l, i) => nodes.push({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
      if (!this.o.noInput) nodes.push({ ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, value: this.box, readOnly: false, rect: [10, 600, 800, 700] });
      if (!this.o.noSendButton && !this.o.noInput) nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
    }
    return { seq: this.seq, hwnd: 777, title: "Fixture Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
  }
  async readValue() {
    return this.box;
  }
  async insert(_w: DesktopWindow, _s: number, _id: string, text: string, mode: string) {
    this.calls.push("insert " + mode);
    if (mode === "paste" && this.fg.hwnd !== 777) throw Object.assign(new Error("foreground is not the target"), { code: "GUARD" });
    this.box = text;
    return { method: mode === "paste" ? ("paste" as const) : ("value" as const), clipboardRestored: true };
  }
  async clear() {
    this.box = "";
    return true;
  }
  async press(_w: DesktopWindow, keys: string) {
    this.calls.push("press " + keys);
    if (this.fg.hwnd !== 777) throw Object.assign(new Error("foreground is not the target"), { code: "GUARD" });
    if (keys === "ENTER") this.submit();
  }
  async invoke(_w: DesktopWindow, _s: number, _id: string, opts?: { background?: boolean }) {
    this.calls.push("invoke" + (opts?.background === true ? " background" : ""));
    if (opts?.background !== true && this.fg.hwnd !== 777) throw Object.assign(new Error("foreground is not the target"), { code: "GUARD" });
    if (this.o.stealsFocus) this.fg = { hwnd: 777, pid: 9001, exe: "fixturechat" };
    this.submit();
    return "Send";
  }
  async expand() {
    return "x";
  }
  private submit() {
    if (this.o.deaf || this.box === "") return;
    const m = this.box;
    this.box = "";
    this.lines.push(...m.split("\n"));
    if (!this.o.mute) setTimeout(() => this.lines.push("Fixture reply: Done."), 30);
  }
  abort() {}
  close() {}
}

const timing = { pollMs: 20, quietMs: 120, replyTimeoutMs: 700, settleMs: 0 };

describe("human-like last resort (mock / local fixture)", () => {
  it("background: no focus change, no key, the reply is new text", async () => {
    const c = new Chat();
    const r = await humanLikeAsk(c, c.window, "Say done please", { timing });
    expect(r).toMatchObject({ ok: true, mode: "background", verifiedNew: true, foregroundRestored: null });
    expect(r.reply).toContain("Fixture reply: Done.");
    expect(c.calls.some((x) => x.startsWith("foreground") || x.startsWith("press"))).toBe(false);
    expect(c.calls).toContain("invoke background");
    expect(c.fg.hwnd).toBe(555);
  });

  it("brief-foreground when the window must come forward, and the previous window is restored", async () => {
    const c = new Chat({ noSendButton: true });
    const r = await humanLikeAsk(c, c.window, "Say done please", { timing });
    expect(r).toMatchObject({ ok: true, mode: "brief-foreground", foregroundRestored: true });
    expect(c.calls).toContain("foreground 777");
    expect(c.calls).toContain("press ENTER");
    expect(c.fg.hwnd).toBe(555);
  });

  it("never claims background when an app stole the focus during the run", async () => {
    const c = new Chat({ stealsFocus: true });
    const r = await humanLikeAsk(c, c.window, "Say done please", { timing });
    expect(r.ok).toBe(true);
    expect(r.mode).toBe("brief-foreground");
  });

  it("failure causes are distinct: no-input-found, send-not-confirmed, no-reply, unreadable", async () => {
    const a = new Chat({ noInput: true });
    expect(await humanLikeAsk(a, a.window, "hello there", { timing })).toMatchObject({ ok: false, failure: "no-input-found", mode: null });
    expect(a.calls.some((x) => x.startsWith("insert"))).toBe(false);
    const b = new Chat({ deaf: true });
    const rb = await humanLikeAsk(b, b.window, "hello there", { timing });
    expect(rb).toMatchObject({ ok: false, failure: "send-not-confirmed" });
    expect(b.box).toBe(""); // what was typed is removed again
    const m = new Chat({ mute: true });
    expect(await humanLikeAsk(m, m.window, "hello there", { timing })).toMatchObject({ ok: false, failure: "no-reply" });
    const u = new Chat({ opaque: true });
    expect(await humanLikeAsk(u, u.window, "hello there", { timing })).toMatchObject({ ok: false, failure: "unreadable", mode: null });
  }, 30_000);

  it("a refusal from the guards stops before anything is typed", async () => {
    const c = new Chat();
    const r = await humanLikeAsk(c, c.window, "hello there", { timing, assertDrivable: async () => { throw Object.assign(new Error("refused: terminal"), { code: "REFUSED" }); } });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(c.calls.some((x) => x.startsWith("insert") || x.startsWith("foreground"))).toBe(false);
  });
});

const req = (text: string): HarnessModelRequest => ({ model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text }] }] });
const drain = async (g: AsyncIterable<{ type: string }>) => {
  const out: Array<Record<string, unknown>> = [];
  for await (const e of g) out.push(e as never);
  return out;
};

function manager(c: Chat, exe = "fixturechat.exe", allowed = true) {
  return new DesktopManager({
    driver: c,
    profiles: new ProfileStore(null),
    grants: { allowed: () => allowed, set: () => undefined },
    apps: () => [{ id: "fixture", name: "Fixture", exe, installed: true, running: true, desktop: {} }],
    timing,
    hostChain: async () => [{ pid: 1, exe: "node.exe" }],
  });
}

describe("human-like through the desktop manager (the normal stream path)", () => {
  it("needs no calibration, runs under the same lock and records the mode used", async () => {
    const c = new Chat();
    const m = manager(c);
    const events = await drain(m.stream("fixture", req("do it"), new AbortController().signal, { humanLike: true }));
    expect(events.map((e) => e.type)).toContain("answered-by");
    expect(events.find((e) => e.type === "text-delta")).toBeDefined();
    expect(m.lastHumanLike.get("fixture")).toMatchObject({ ok: true, mode: "background" });
  });

  it("refuses a terminal, and when desktop control is switched off, without typing", async () => {
    const c = new Chat();
    const t = await drain(manager(c, "WindowsTerminal.exe").stream("fixture", req("x"), new AbortController().signal, { humanLike: true }));
    expect(String((t.find((e) => e.type === "error") as { error: { detail: string } }).error.detail)).toMatch(/refused/);
    const off = await drain(manager(c, "fixturechat.exe", false).stream("fixture", req("x"), new AbortController().signal, { humanLike: true }));
    expect(String((off.find((e) => e.type === "error") as { error: { detail: string } }).error.detail)).toMatch(/switched off/);
    expect(c.calls.some((x) => x.startsWith("insert"))).toBe(false);
  });

  it("a failure is an error event with its cause, so the normal fallback logic applies", async () => {
    const c = new Chat({ mute: true });
    const events = await drain(manager(c).stream("fixture", req("do it"), new AbortController().signal, { humanLike: true }));
    expect(String((events.find((e) => e.type === "error") as { error: { detail: string } }).error.detail)).toMatch(/^\[no-reply\]/);
  });
});

describe("human-like is the last desktop way in the plan", () => {
  const ev = (over: Partial<DesktopEvidence>): DesktopEvidence => ({ frameworks: [], cdpPortFromCmdline: null, cdp: null, uia: null, uiaOpaque: false, notes: [], ...over });
  it("comes after CDP, UIA and OCR; not for a game window", () => {
    const p = planDesktop(ev({ frameworks: [{ framework: "electron", score: 4, evidence: ["file resources/app.asar"], note: "" }], uia: { windowTitle: "t", nodeCount: 40, byType: {}, editable: 1, buttons: 3, truncated: false } }));
    const order = p.ways.map((w) => w.mechanism);
    expect(order[order.length - 1]).toBe("human-like");
    expect(order.indexOf("electron-cdp")).toBeLessThan(order.indexOf("uia"));
    expect(order.indexOf("uia")).toBeLessThan(order.indexOf("human-like"));
    const game = planDesktop(ev({ frameworks: [{ framework: "game-engine", score: 3, evidence: ["file UnityPlayer.dll"], note: "" }], uia: { windowTitle: "g", nodeCount: 1, byType: {}, editable: 0, buttons: 0, truncated: false }, uiaOpaque: true }));
    expect(game.status).toBe("unconnectable");
    expect(game.ways.some((w) => w.mechanism === "human-like")).toBe(false);
  });
});
