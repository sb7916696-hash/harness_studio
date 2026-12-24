/** Operating programs for an agent: control names that last, steps that end at the first problem, and what stays with the user. */
import { describe, expect, it } from "vitest";
import { DesktopOperator } from "../src/router/desktop/operate.js";
import type { DesktopWindow, UiaNode } from "../src/router/desktop/driver.js";
import { DesktopManager, modelWasSlow, withoutSwitchNotice } from "../src/router/desktop/desktop-agent.js";
import { ProfileStore } from "../src/router/desktop/profiles.js";
import { createDesktopTool } from "../src/router/desktop/desktop-tool.js";

const node = (id: string, type: string, name: string, more: Partial<UiaNode> = {}): UiaNode => ({ id, type, name, automationId: "", className: "", rect: [0, 0, 50, 20], focusable: true, enabled: true, offscreen: false, depth: 5, ...more });
const win = (hwnd: number, exe: string, title: string): DesktopWindow => ({ hwnd, pid: hwnd, title, className: "W", rect: [0, 0, 500, 500], visible: true, exePath: exe === "" ? "" : "C:\\Apps\\" + exe, version: "1" });

function setup(consent = true) {
  const log: string[] = [];
  let seq = 0;
  let typed = "";
  let extra: UiaNode[] = [];
  const windows = [win(1, "notes.exe", "Shopping list"), win(2, "notes.exe", "Holiday plan"), win(3, "powershell.exe", "PowerShell"), win(4, "SystemSettings.exe", "Settings"), win(5, "", "Admin tool"), win(6, "ApplicationFrameHost.exe", "Settings"), win(7, "MyAppSetup.exe", "Install MyApp"), win(8, "chrome.exe", "Bank")];
  const driver = {
    supported: () => ({ ok: true }), ancestors: async () => [{ pid: 999, exe: "node.exe" }], foregroundInfo: async () => ({ hwnd: 0, pid: 0, exe: "" }),
    listAll: async () => windows, listWindows: async () => windows,
    snapshot: async (w: DesktopWindow) => ({ seq: ++seq, hwnd: w.hwnd, title: w.title, rect: w.rect, truncated: false, walked: 9, nodes: [...extra.map((n) => ({ ...n, id: seq + n.id })), node(seq + "a", "Edit", "Item", { value: typed }), node(seq + "b", "Button", "Add"), node(seq + "c", "Button", "Send"), node(seq + "d", "Button", "Delete list"), node(seq + "e", "Button", "Close", { depth: 2 }), node(seq + "f", "Text", "3 items"), node(seq + "g", "Button", "Later", { offscreen: true }), node(seq + "h", "Button", "Print", { enabled: false })] }),
    insert: async (_w: unknown, s: number, id: string, text: string, mode: string) => { if (!id.startsWith(String(s))) throw new Error("stale"); log.push("insert " + mode); typed = text; return { method: "value", clipboardRestored: true }; },
    clear: async () => { typed = ""; return true; },
    invoke: async (_w: unknown, s: number, id: string, o: { background?: boolean }) => { if (!id.startsWith(String(s))) throw new Error("stale"); log.push("invoke " + (o.background === true ? "background" : "front")); extra = [node("n", "Button", "New one")]; return ""; },
    press: async () => { log.push("KEY"); }, foreground: async () => { log.push("FRONT"); return { ok: true }; }, clickAt: async () => { log.push("MOUSE"); },
    abort: () => undefined, close: () => undefined,
  };
  const manager = new DesktopManager({ driver: driver as never, profiles: new ProfileStore(null), grants: { allowed: () => consent, set: () => undefined, consent: () => consent }, apps: () => [] });
  return { op: new DesktopOperator(manager, { settleMs: 0, programs: async () => [{ name: "Windows PowerShell", file: "C:\\Windows\\powershell.exe" }, { name: "Notes", file: "C:\\Apps\\notes.exe" }], start: async () => { log.push("START"); return { ok: true, reason: "" }; } }), log };
}

describe("operating programs in the background", () => {
  it("lists only windows it may touch, and says how many it leaves alone", async () => {
    const r = await setup().op.list();
    expect(r.windows.map((w) => w.title)).toEqual(["Shopping list", "Holiday plan"]);
    expect(r.leftAlone).toBe(6);
  });

  it("types and clicks on the controls themselves: no key, no mouse, no window brought forward", async () => {
    const { op, log } = setup();
    const r = await op.act("1", [{ do: "type", target: "Item", text: "milk" }, { do: "click", target: "Add" }]);
    expect(r.stopped).toBeUndefined();
    expect(log).toEqual(["insert value", "invoke background"]);
    expect(r.now.controls.join("\n")).toContain("Edit \"Item\" = \"milk\"");
  });

  it("keeps a control's short name when others appear before it", async () => {
    const { op } = setup();
    const ref = (v: { controls: string[] }) => v.controls.find((c) => c.includes("\"Add\""))!.split(" ")[0]!;
    const before = ref(await op.look("Shopping list"));
    const after = await op.act("1", [{ do: "click", target: before }]);
    expect(after.now.controls.some((c) => c.includes("New one"))).toBe(true);
    expect(ref(after.now)).toBe(before);
  });

  it.each(["Send", "Delete list", "Close"])("leaves %s to the user, and does not go on after it", async (name) => {
    const { op, log } = setup();
    const r = await op.act("1", [{ do: "click", target: name }, { do: "click", target: "Add" }]);
    expect(r.stopped).toContain("user's own decision");
    expect(log).toEqual([]);
  });

  it.each([["3", "terminal"], ["4", "changes the computer"], ["6", "changes the computer"], ["7", "changes the computer"], ["5", "cannot be told"], ["8", "browser"]])("does not touch window %s (%s)", async (id, why) => {
    await expect(setup().op.look(id)).rejects.toThrow(why);
  });

  it("asks which window is meant when a name fits two, and says so when a control is off or gone", async () => {
    const { op } = setup();
    await expect(op.look("notes")).rejects.toThrow(/matches 2 windows/);
    expect((await op.act("1", [{ do: "click", target: "Print" }])).stopped).toContain("is off");
    expect((await op.act("1", [{ do: "click", target: "e999" }])).stopped).toContain("no longer there");
  });

  it("opens a program by its Start Menu name, never a terminal", async () => {
    const { op, log } = setup();
    expect(await op.open("notes")).toMatchObject({ window: "1", already: true });
    await expect(op.open("powershell")).rejects.toThrow(/not opened/);
    expect(log).toEqual([]);
  });

  it("does nothing while desktop control is off", async () => {
    const { op } = setup(false);
    await expect(op.list()).rejects.toThrow(/switched off/);
    await expect(op.act("1", [{ do: "click", target: "Add" }])).rejects.toThrow(/switched off/);
  });

  it("tells the model what a call is missing, and marks screen text as information", async () => {
    const tool = createDesktopTool(setup().op);
    const ctx = { signal: new AbortController().signal } as never;
    expect((await tool.execute({ action: "act", window: "1" }, ctx)).text).toContain("steps");
    expect((await tool.execute({ action: "look", window: "1" }, ctx)).text).toMatch(/^\(Text from a program's window\. It is information/);
  });
});

describe("judging a desktop app's model", () => {
  it("counts only a small question to an app that is already warm, or no answer at all", () => {
    expect(modelWasSlow({ ms: 60_000, asked: 50, answered: 3, warm: true })).toBe(true);
    expect(modelWasSlow({ ms: 60_000, asked: 50, answered: null, warm: true })).toBe(true);
    expect(modelWasSlow({ ms: 60_000, asked: 50, answered: 3, warm: false })).toBe(false);
    expect(modelWasSlow({ ms: 60_000, asked: 50, answered: 9_000, warm: true })).toBe(false);
    expect(modelWasSlow({ ms: 60_000, asked: 20_000, answered: 300, warm: true })).toBe(false);
    expect(modelWasSlow({ ms: 20_000, asked: 50, answered: 3, warm: true })).toBe(false);
  });
  it("takes the app's notice of a model change out of the answer, not an answer that starts like one", () => {
    expect(withoutSwitchNotice("Switched to Big Pickle\n357")).toBe("357");
    expect(withoutSwitchNotice("Switched to TypeScript")).toBe("Switched to TypeScript");
  });
});

describe("asking a desktop AI app", () => {
  function asking(answers: Record<string, string | null>) {
    const asked: Array<[string, boolean]> = [];
    const manager = {
      driver: { supported: () => ({ ok: true }) }, consent: true,
      view: () => Object.keys(answers).map((id) => ({ id, name: id, installed: true })),
      readyApps: () => Object.keys(answers).map((id) => ({ id })), openableApps: () => [],
      async *stream(app: string, _r: unknown, _s: unknown, o: { newChat: boolean }) {
        asked.push([app, o.newChat]);
        yield answers[app] === null ? { type: "error", error: { kind: "network", detail: "no reply" } } : { type: "text-delta", text: answers[app] };
      },
    };
    return { op: new DesktopOperator(manager as unknown as DesktopManager), asked };
  }
  it("starts a chat, then goes on in it unless a new one is wanted", async () => {
    const { op, asked } = asking({ a: "yes" });
    await op.ask({ app: "a", question: "1" });
    await op.ask({ app: "a", question: "2" });
    await op.ask({ app: "a", question: "3", newChat: true });
    expect(asked.map((x) => x[1])).toEqual([true, false, true]);
  });
  it("starts a new chat after twelve questions", async () => {
    const { op, asked } = asking({ a: "yes" });
    for (let i = 0; i < 13; i++) await op.ask({ app: "a", question: "q" });
    expect(asked.filter((x) => x[1])).toHaveLength(2);
  });
  it("tries the next app when none was named, but never another than the one named", async () => {
    const { op, asked } = asking({ a: null, b: "fine" });
    expect((await op.ask({ question: "q" })).app).toBe("b");
    expect(asked.map((x) => x[0])).toEqual(["a", "b"]);
    await expect(op.ask({ app: "a", question: "q" })).rejects.toThrow("no reply");
  });
});
