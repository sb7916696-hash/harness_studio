/** An app that works inside projects is moved to the harness's own folder before anything is typed. In-memory app (mock). */
import { describe, expect, it } from "vitest";
import { converse } from "../src/router/desktop/calibrate.js";
import { ensureHarnessChat } from "../src/router/desktop/harness-chat.js";
import { ensureOwnProject, shownProject } from "../src/router/desktop/own-project.js";
import type { DesktopDriver, DesktopWindow, UiaNode } from "../src/router/desktop/driver.js";

const base = { automationId: "", className: "", focusable: true, enabled: true, offscreen: false, depth: 1 };
const FOLDER = "C:\\Users\\u\\.harness\\app-projects\\some-app";
const box: UiaNode = { ...base, id: "in", type: "Edit", name: "Prompt", value: "", readOnly: false, rect: [200, 370, 1070, 414] };
const at = (id: string, name: string, top: number, type = "Button"): UiaNode => ({ ...base, id, type, name, rect: [200, top, 600, top + 28] });
const window: DesktopWindow = { hwnd: 1, pid: 5, title: "App", className: "X", rect: [0, 0, 1280, 800], visible: true, exePath: "C:/a/app.exe", version: "1" };

/** A new-chat screen with a project button under the box; pressing it lists projects, "Add project" opens a folder box. */
class ProjectApp {
  screen: "chat" | "list" | "dialog" = "chat";
  project = "C:\\";
  pressed: string[] = [];
  typed: string[] = [];
  constructor(readonly known: string[] = [], readonly takesFolder = true) {}
  nodes(): UiaNode[] {
    if (this.screen === "chat") return [box, at("p", "P " + this.project, 468), at("a", "Add images and files", 422)];
    if (this.screen === "dialog") return [];
    return [{ ...base, id: "q", type: "ComboBox", name: "Search projects", rect: [434, 166, 868, 194] }, at("other", "M mine C:\\mine", 206, "ListItem"), ...this.known.map((k, i) => at("k" + i, "K " + k, 240 + i * 30, "ListItem")), at("add", "Add project CTRL O", 316, "ListItem")];
  }
  async snapshot() {
    const nodes = this.nodes();
    return { seq: 1, hwnd: 1, title: "App", rect: window.rect, nodes, truncated: false, walked: nodes.length };
  }
  async invoke(_w: unknown, _s: number, id: string) {
    const name = this.nodes().find((n) => n.id === id)!.name;
    this.pressed.push(id);
    if (id === "p") this.screen = "list";
    else if (id === "add") this.screen = "dialog";
    else { this.project = name.slice(2); this.screen = "chat"; }
    return name;
  }
  async chooseFolder(_w: unknown, folder: string) {
    if (this.screen !== "dialog" || !this.takesFolder) return { chosen: false };
    this.typed.push(folder);
    this.project = folder;
    this.screen = "chat";
    return { chosen: true };
  }
  async press() { this.screen = "chat"; }
  async insert() { return { method: "value" as const, clipboardRestored: true }; }
}
const run = (app: ProjectApp) => ensureOwnProject(app as unknown as DesktopDriver, window, FOLDER, { settleMs: 0, dialogMs: 30 });

describe("the folder an app works in", () => {
  it("is read from the labels by the message box only", () => {
    expect(shownProject([box, at("p", "P C:\\", 468)], FOLDER).state).toBe("other");
    expect(shownProject([box, at("p", "C:", 468)], FOLDER).state).toBe("other");
    expect(shownProject([box, at("p", FOLDER, 468)], FOLDER).state).toBe("own");
    // A chat app shows no folder; a path in the conversation far above the box is not the project.
    expect(shownProject([box, at("t", "see C:\\temp\\x", 40, "Text"), at("a", "Add images and files", 422)], FOLDER).state).toBe("none");
    expect(shownProject([box, at("m", "Note: a plan", 468, "Text")], FOLDER).state).toBe("none");
  });

  it("is added through the app's own folder box when it is another one", async () => {
    const app = new ProjectApp();
    expect(await run(app)).toEqual({ state: "switched" });
    expect(app.pressed).toEqual(["p", "add"]);
    expect(app.typed).toEqual([FOLDER]);
  });

  it("is chosen from the list when the app already knows it, never another project", async () => {
    const app = new ProjectApp([FOLDER]);
    expect(await run(app)).toEqual({ state: "switched" });
    expect(app.pressed).toEqual(["p", "k0"]);
  });

  it("refuses when it cannot be changed", async () => {
    const app = new ProjectApp([], false);
    expect(await run(app)).toEqual({ state: "refused", shown: "P C:\\" });
    expect(app.pressed).toEqual(["p", "add"]);
    expect(app.screen).toBe("chat");
  });
});

describe("a new chat in an app that lists one per project", () => {
  const app = (names: string[], pressed: string[]) => ({
    snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: window.rect, nodes: [box, ...names.map((n, i) => at("n" + i, n, 40 + i * 30))], truncated: false, walked: names.length }),
    invoke: async (_w: unknown, _s: number, id: string) => (pressed.push(id), id),
    press: async () => undefined,
  }) as unknown as DesktopDriver;

  it("is made in the harness's own project, never in one of the user's", async () => {
    const pressed: string[] = [];
    const got = await ensureHarnessChat(app(["New chat in shop", "New chat in some-app"], pressed), window, null, { settleMs: 0, folder: FOLDER });
    expect(got.state).toBe("new");
    expect(pressed).toEqual(["n1"]);
  });

  it("uses its own project's control even when that only shows on hover, never the plain New chat", async () => {
    const pressed: string[] = [];
    const hover = { ...at("own", "New chat in some-app", 100), rect: [299, 100, 299, 124] as [number, number, number, number] };
    const nodes = [box, at("plain", "New chat", 40), at("other", "New chat in shop", 70), hover];
    const driver = { snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: window.rect, nodes, truncated: false, walked: 4 }), invoke: async (_w: unknown, _s: number, id: string) => (pressed.push(id), id), press: async () => { throw new Error("key"); } } as unknown as DesktopDriver;
    expect((await ensureHarnessChat(driver, window, null, { settleMs: 0, folder: FOLDER })).state).toBe("new");
    expect(pressed).toEqual(["own"]);
    expect((await ensureHarnessChat(driver, window, null, { settleMs: 0, folder: "C:/x/elsewhere", newChatShortcut: "CTRL+N" })).state).toBe("current");
    expect(pressed).toEqual(["own"]);
  });

  it("is not made at all when only the user's projects offer one", async () => {
    const pressed: string[] = [];
    const saved = { type: "Button", name: "New chat in shop", automationId: "" };
    expect((await ensureHarnessChat(app(["New chat in shop"], pressed), window, null, { settleMs: 0, folder: FOLDER })).state).toBe("current");
    expect((await ensureHarnessChat(app(["New chat in shop"], pressed), window, null, { settleMs: 0, folder: FOLDER, newChatHint: saved })).state).toBe("current");
    expect(pressed).toEqual([]);
  });
});

describe("an app that shows its side bar a moment late", () => {
  it("is given a few more looks before the open chat is used", async () => {
    let looks = 0;
    const pressed: string[] = [];
    const driver = {
      snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: window.rect, nodes: ++looks < 3 ? [box] : [box, at("n", "New chat", 40, "Hyperlink")], truncated: false, walked: 2 }),
      invoke: async (_w: unknown, _s: number, id: string) => (pressed.push(id), id),
      press: async () => undefined,
    } as unknown as DesktopDriver;
    expect((await ensureHarnessChat(driver, window, null, { settleMs: 0 })).state).toBe("new");
    expect(pressed).toEqual(["n"]);
  });
});

/** A chat window Windows will not bring forward: only its controls can be used. */
function behind(takesButton: boolean) {
  const calls: string[] = [];
  let value = "";
  const lines = ["How can I help today?"];
  const driver = {
    foreground: async () => ({ ok: false, foreground: { hwnd: 2, pid: 2, exe: "other" } }),
    snapshot: async () => {
      const text = lines.map((l, i): UiaNode => ({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
      const nodes = [...text, { ...base, id: "in", type: "Edit", name: "Message", value, readOnly: false, rect: [10, 600, 800, 700] as [number, number, number, number] }, ...(takesButton ? [{ ...base, id: "send", type: "Button", name: "Send", rect: [810, 660, 880, 700] as [number, number, number, number] }] : [])];
      return { seq: 1, hwnd: 1, title: "Chat", rect: window.rect, nodes, truncated: false, walked: nodes.length };
    },
    readValue: async () => value,
    insert: async (_w: unknown, _s: number, _i: string, t: string) => ((value = t), { method: "value" as const, clipboardRestored: true }),
    clear: async () => ((value = ""), true),
    press: async () => { calls.push("key"); },
    invoke: async (_w: unknown, _s: number, _i: string, opts?: { background?: boolean }) => {
      calls.push("invoke" + (opts?.background === true ? " behind" : ""));
      lines.push(value, "PONG");
      value = "";
      return "Send";
    },
  } as unknown as DesktopDriver;
  return { driver, calls, left: () => value };
}
const quick = { pollMs: 10, quietMs: 50, replyTimeoutMs: 2000, settleMs: 0 };

describe("a window Windows keeps behind another", () => {
  it("is still talked to through its own controls, with no key pressed", async () => {
    const app = behind(true);
    const got = await converse(app.driver, window, "Reply with exactly one word: PONG", { timing: quick });
    expect(got.reply).toContain("PONG");
    expect(app.calls).toEqual(["invoke behind"]);
  });

  it("is never brought forward when apps are kept in the background, even if Windows would allow it", async () => {
    const app = behind(true);
    let asked = 0;
    app.driver.foreground = async () => (asked++, { ok: true, foreground: { hwnd: 1, pid: 1, exe: "x" } });
    expect((await converse(app.driver, window, "Reply with exactly one word: PONG", { timing: quick, keepBehind: true })).reply).toContain("PONG");
    expect(asked).toBe(0);
    expect(app.calls).toEqual(["invoke behind"]);
    await expect(converse(behind(false).driver, window, "Reply with exactly one word: PONG", { timing: quick, keepBehind: true })).rejects.toMatchObject({ code: "NEEDS_FRONT" });
  });

  it("is reported as refused when its controls cannot send, and the box is left empty", async () => {
    const app = behind(false);
    await expect(converse(app.driver, window, "Reply with exactly one word: PONG", { timing: quick })).rejects.toMatchObject({ code: "FOREGROUND" });
    expect(app.calls).toEqual([]);
    expect(app.left()).toBe("");
  });
});
