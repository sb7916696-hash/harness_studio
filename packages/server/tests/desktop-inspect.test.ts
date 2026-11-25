/**
 * The read-only desktop inspection (router/desktop/inspect.ts, DesktopManager.inspect) with a fake driver: it needs the user's
 * consent, never types, clicks, focuses or invokes, and calls a window with no readable content UNCONNECTABLE.
 */
import { describe, expect, it } from "vitest";
import { DesktopManager, desktopConnectability, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { authStateOf, inspectSnapshot } from "../src/router/desktop/inspect.js";
import { connectabilityOf } from "../src/desktop-scan.js";

const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 };
const win: DesktopWindow = { hwnd: 5, pid: 4242, title: "Some Chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:\\x\\somechat.exe", version: "9.1" };
const text = (i: number, name: string): UiaNode => ({ ...base, id: "t" + i, type: "Text", name, rect: [10, 100 + i * 20, 900, 118 + i * 20] });
const input: UiaNode = { ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", focusable: true, readOnly: false, rect: [10, 600, 800, 700] };
const send: UiaNode = { ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] };
const snap = (nodes: UiaNode[]) => ({ seq: 1, hwnd: 5, title: "Some Chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length });

class Driver implements DesktopDriver {
  ops: string[] = [];
  constructor(private nodes: UiaNode[], private windows: DesktopWindow[] = [win]) {}
  supported() { return { ok: true as const }; }
  async listWindows() { this.ops.push("listWindows"); return this.windows; }
  async ancestors() { return [{ pid: 1, exe: "node.exe" }]; }
  async foregroundInfo() { this.ops.push("foregroundInfo"); return { hwnd: 1, pid: 1, exe: "x" }; }
  async foreground() { this.ops.push("foreground"); return { ok: true, foreground: { hwnd: 5, pid: 4242, exe: "somechat" } }; }
  async snapshot() { this.ops.push("snapshot"); return snap(this.nodes); }
  async readValue() { this.ops.push("readValue"); return ""; }
  async insert(): Promise<never> { this.ops.push("insert"); throw new Error("must not type"); }
  async clear() { this.ops.push("clear"); return true; }
  async press() { this.ops.push("press"); }
  async invoke() { this.ops.push("invoke"); return ""; }
  async expand() { this.ops.push("expand"); return ""; }
  abort() { /* nothing runs */ }
  close() { /* nothing runs */ }
}

function manager(driver: Driver, allowed: boolean) {
  return new DesktopManager({
    driver, profiles: new ProfileStore(null), grants: { allowed: () => allowed, set: () => undefined },
    apps: () => [{ id: "somechat", name: "Some Chat", exe: "somechat.exe", installed: true, running: true, desktop: {} }],
    timing: { settleMs: 1 },
  });
}

describe("inspectSnapshot", () => {
  it("a readable window with a message box and a send control can receive a prompt and return output", () => {
    const r = inspectSnapshot("somechat", win, snap([text(0, "How can I help today?"), input, send]), 1);
    expect(r).toMatchObject({ windowPresent: true, inspectable: true, canReceivePrompt: true, canReturnOutput: true, authState: "signed-in", connectability: "CONNECTABLE", identity: { exe: "somechat.exe", version: "9.1", pid: 4242 } });
    expect(r.controls).toMatchObject({ messageBox: true, sendControl: true });
  });
  it("a window with no text and no message box is UNCONNECTABLE with the reason", () => {
    const r = inspectSnapshot("somechat", win, snap([{ ...base, id: "p", type: "Pane", name: "", rect: [0, 0, 1000, 800] }]), 1);
    expect(r.inspectable).toBe(false);
    expect(r.connectability).toBe("UNCONNECTABLE");
    expect(r.reason).toMatch(/no text and no message box/);
    expect(r.canReceivePrompt).toBe(false);
  });
  it("a sign-in prompt without a message box needs the user, and is not UNCONNECTABLE", () => {
    const nodes = [text(0, "Welcome"), { ...base, id: "b", type: "Button", name: "Sign in", focusable: true, rect: [100, 300, 200, 340] } as UiaNode];
    const r = inspectSnapshot("somechat", win, snap(nodes), 1);
    expect(r.authState).toBe("sign-in-required");
    expect(r.connectability).toBe("NEEDS_ATTENTION");
    expect(authStateOf(nodes, false)).toBe("sign-in-required");
  });
  it("readable text but no writable box is UNCONNECTABLE for prompting", () => {
    const r = inspectSnapshot("somechat", win, snap([text(0, "Read-only document body")]), 1);
    expect(r.connectability).toBe("UNCONNECTABLE");
    expect(r.canReturnOutput).toBe(true);
    expect(r.canReceivePrompt).toBe(false);
  });
});

describe("DesktopManager.inspect", () => {
  it("without the user's consent it returns null and does not even list windows", async () => {
    const d = new Driver([text(0, "hi"), input, send]);
    expect(await manager(d, false).inspect("somechat")).toBeNull();
    expect(d.ops).toEqual([]);
  });
  it("with consent it only lists windows and takes snapshots: no focus, typing, click or invoke", async () => {
    const d = new Driver([text(0, "hi"), input, send]);
    const m = manager(d, true);
    const r = await m.inspect("somechat");
    expect(r?.connectability).toBe("CONNECTABLE");
    expect(d.ops.every((o) => o === "listWindows" || o === "snapshot")).toBe(true);
    expect(m.view()[0]!.inspection?.canReceivePrompt).toBe(true);
    expect(m.view()[0]!.connectability).toBe("CONNECTABLE");
  });
  it("an unreadable window is UNCONNECTABLE after a few looks", async () => {
    const d = new Driver([{ ...base, id: "p", type: "Pane", name: "", rect: [0, 0, 5, 5] }]);
    const r = await manager(d, true).inspect("somechat");
    expect(r?.connectability).toBe("UNCONNECTABLE");
    expect(d.ops.filter((o) => o === "snapshot").length).toBe(4);
  });
  it("a closed app is not UNCONNECTABLE, it just is not running", async () => {
    const d = new Driver([], []);
    const r = await manager(d, true).inspect("somechat");
    expect(r).toMatchObject({ windowPresent: false, connectability: "NEEDS_ATTENTION" });
    expect(r?.reason).toMatch(/not running/);
  });
  it("a terminal or browser is refused, never inspected", async () => {
    const d = new Driver([text(0, "x")]);
    const m = new DesktopManager({ driver: d, profiles: new ProfileStore(null), grants: { allowed: () => true, set: () => undefined }, apps: () => [{ id: "term", name: "Terminal", exe: "powershell.exe", installed: true, running: true, desktop: {} }], timing: { settleMs: 1 } });
    const r = await m.inspect("term");
    expect(r?.connectability).toBe("UNCONNECTABLE");
    expect(r?.reason).toMatch(/refused/);
    expect(d.ops).not.toContain("snapshot");
  });
});

describe("connectability", () => {
  it("maps desktop states", () => {
    expect(desktopConnectability("ready", null)).toBe("CONNECTED");
    expect(desktopConnectability("not-inspectable", null)).toBe("UNCONNECTABLE");
    expect(desktopConnectability("ungranted", null)).toBe("NEEDS_CONSENT");
    expect(desktopConnectability("failed", null)).toBe("NEEDS_ATTENTION");
  });
  it("a scanned GUI app with no registry entry for any interface is UNCONNECTABLE; one with a desktop entry is CONNECTABLE (owner-approved spec change: no consent needed)", () => {
    const gui = { status: "not connectable" as const, reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE" as const, kind: "gui" as const, transport: "ASSISTED" as const };
    expect(connectabilityOf({ ...gui, id: "no-such-app" }).connectability).toBe("UNCONNECTABLE");
    expect(connectabilityOf({ ...gui, id: "chatgpt" }).connectability).toBe("CONNECTABLE"); // owner-approved spec change (was NEEDS_CONSENT)
    expect(connectabilityOf({ ...gui, id: "x", status: "needs attention", reasonCode: "HEADLESS_COMMAND_FAILED" }).connectability).toBe("UNCONNECTABLE");
    expect(connectabilityOf({ ...gui, id: "x", status: "needs attention", reasonCode: "HEADLESS_COMMAND_FAILED", handshake: { ok: false, at: 1, ms: 1, pid: null, model: null, excerpt: "" } }).connectability).toBe("NEEDS_ATTENTION");
    expect(connectabilityOf({ ...gui, id: "x", status: "ready", reasonCode: "READY_NOT_TESTED", transport: "CLI-ACP" }).connectability).toBe("CONNECTABLE");
  });
});
