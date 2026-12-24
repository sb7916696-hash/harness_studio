/** Getting past an app's own screens to its message box. In-memory app (mock). */
import { describe, expect, it } from "vitest";
import { forwardControls, unblockApp } from "../src/router/desktop/app-assistant.js";
import { chooseMode, modeSwitch } from "../src/router/desktop/mode-choice.js";
import { looksSubmitting, sendButtons } from "../src/router/desktop/heuristics.js";
import { brainChoice } from "../src/router/desktop/brain-choice.js";
import { resolveStarter } from "../src/router/desktop/index.js";
import { copiedReply, fragmented, needsExact } from "../src/router/desktop/reply-readers.js";
import fs from "node:fs";
import path from "node:path";
import type { DesktopDriver, DesktopWindow, UiaNode } from "../src/router/desktop/driver.js";

const base = { automationId: "", className: "", focusable: true, enabled: true, offscreen: false, depth: 1 };
const button = (name: string, i: number): UiaNode => ({ ...base, id: "b" + i, type: "Button", name, rect: [0, i * 20, 100, i * 20 + 18] });
const window = (hwnd: number, extra: Partial<DesktopWindow> = {}): DesktopWindow => ({ hwnd, pid: 5, title: "App", className: "X", rect: [0, 0, 500, 500], visible: true, exePath: "C:/a/app.exe", version: "1", ...extra });

/** Starts on a user's broken project; "Open project" shows a folder box; the new project's chat button leads to the message box. */
class Stuck {
  screen: "missing" | "dialog" | "listed" | "chat" = "missing";
  pressed: string[] = [];
  chosen = "";
  main = window(1);
  async snapshot(w: DesktopWindow) {
    let nodes: UiaNode[];
    if (this.screen === "chat") nodes = [button("Open project", 5), { ...base, id: "in", type: "Edit", name: "Message", value: "", readOnly: false, rect: [0, 300, 400, 380] }];
    else if (this.screen === "listed") nodes = [button("Open project", 5), button("New chat in nexus", 6), button("New chat in app", 7)];
    else nodes = [button("Remove project", 1), button("Sign in", 2), button("Locate folder...", 3), button("Wallet", 4), button("Open project", 5), button("New chat in nexus", 6)];
    return { seq: 1, hwnd: w.hwnd, title: w.title, rect: w.rect, nodes, truncated: false, walked: nodes.length };
  }
  async chooseFolder(_w: DesktopWindow, folder: string) {
    if (this.screen !== "dialog") return { chosen: false };
    this.chosen = folder;
    this.screen = "listed";
    return { chosen: true };
  }
  async invoke(w: DesktopWindow, _s: number, id: string) {
    const snap = await this.snapshot(w);
    const name = snap.nodes.find((n) => n.id === id)!.name;
    this.pressed.push(name);
    if (name === "Open project") this.screen = "dialog";
    if (name === "New chat in app") this.screen = "chat";
    return name;
  }
}

describe("getting past an app's own screens", () => {
  it("opens the harness's own project and never touches a project of the user's or a forbidden button", async () => {
    const app = new Stuck();
    const steps: string[] = [];
    const ready = await unblockApp(app as unknown as DesktopDriver, app.main, { folder: () => "C:/Users/u/.harness/app-projects/app", settleMs: 0, loadMs: 50, onStep: (s) => steps.push(s) });
    expect(ready).toBe(true);
    expect(app.pressed).toEqual(["Open project", "New chat in app"]);
    expect(app.chosen).toBe("C:/Users/u/.harness/app-projects/app");
    expect(steps.join(" ")).toContain("chose the project folder");
  });

  it("never offers sign-in, payment, agreement or removal buttons, whatever their order", () => {
    const names = forwardControls(["Sign in", "Upgrade to Pro", "I agree", "Allow", "Delete chat", "Remove project", "Locate folder...", "Continue with Google", "Not now", "New chat"].map(button)).map((n) => n.name);
    expect(names).toEqual(["New chat", "Not now"]);
  });

  it("never presses the window's own close button, but does close a box over the chat", () => {
    const frame = [0, 0, 1000, 800] as const;
    const corner: UiaNode = { ...button("Close", 1), rect: [955, 0, 1000, 32] };
    const overlay: UiaNode = { ...button("Close", 2), rect: [600, 200, 640, 232] };
    expect(forwardControls([corner, overlay], [...frame]).map((n) => n.id)).toEqual(["b2"]);
  });

  it("gives up when there is no safe way forward", async () => {
    const app = new Stuck();
    app.snapshot = async (w: DesktopWindow) => ({ seq: 1, hwnd: w.hwnd, title: "App", rect: w.rect, nodes: [button("Sign in", 1)], truncated: false, walked: 1 });
    expect(await unblockApp(app as unknown as DesktopDriver, app.main, { folder: () => "x", settleMs: 0, loadMs: 30 })).toBe(false);
    expect(app.pressed).toEqual([]);
  });

  it("takes the brain's number only when it names a listed option", async () => {
    const reply = (content: string) => ({ sources: { env: { HARNESS_LOCAL_ENDPOINT: "http://127.0.0.1:1/v1" }, fetchFn: async () => ({ ok: true, status: 200, text: async () => "{}" }) }, fetchFn: (async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) })) as unknown as typeof fetch });
    expect(await brainChoice("g", ["New chat", "Close"], reply("2"))).toBe(1);
    expect(await brainChoice("g", ["New chat", "Close"], reply("7"))).toBeNull();
    expect(await brainChoice("g", ["New chat", "Close"], reply("sign in"))).toBeNull();
  });
});

describe("an installer's starter program", () => {
  const files = (dirs: string[]) => ({ readdirSync: () => dirs, existsSync: () => true }) as unknown as Parameters<typeof resolveStarter>[1];

  it("is replaced by the newest version's program", () => {
    const stub = path.join("C:/a/Gemini", "Gemini.exe");
    expect(resolveStarter(stub, files(["app-1.9.0", "app-1.21.1", "packages"]))).toBe(path.join("C:/a/Gemini", "app-1.21.1", "Gemini.exe"));
  });

  it("is kept when there are no version folders", () => {
    expect(resolveStarter("C:/a/x.exe", files(["resources"]))).toBe("C:/a/x.exe");
  });
});

describe("the Windows driver script", () => {
  it("uses only number types Windows PowerShell 5.1 knows (a missing one broke every key press)", () => {
    const script = fs.readFileSync(new URL("../src/router/desktop/desktop-driver.ps1", import.meta.url), "utf8");
    expect(script).not.toMatch(/\[(ushort|uint|ulong|short)(\[\])?\]\$/);
  });
});

describe("a reply with code, read from a web view", () => {
  const driver = (copied: string, pressed: string[]) =>
    ({
      snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: [0, 0, 1, 1], nodes: [button("Copy prompt", 1), button("Copy", 2), button("Copy code", 3), { ...button("Copy", 4), offscreen: true }], truncated: false, walked: 4 }),
      copyText: async (_w: unknown, _s: number, id: string) => {
        pressed.push(id);
        return { text: copied, clipboardRestored: true, how: "button" };
      },
    }) as unknown as DesktopDriver;
  const seen = "File: todo.js export function addTodo";

  it("is taken from the newest reply's Copy control", async () => {
    const pressed: string[] = [];
    expect(await copiedReply(driver("File: todo.js\r\nexport function addTodo", pressed), window(1), "build it", seen)).toBe("File: todo.js\nexport function addTodo");
    expect(pressed).toEqual(["b4"]);
  });

  it("is not replaced by the prompt or by a scrap", async () => {
    expect(await copiedReply(driver("build it", []), window(1), "build it", seen)).toBeNull();
    expect(await copiedReply(driver("x", []), window(1), "build it", seen)).toBeNull();
  });

  it("is never an earlier answer, and waits for the control of the new one", async () => {
    const long = "The store keeps every expense in a JSON file and rejects a bad date.";
    expect(await copiedReply(driver("The page shows a form, a list with delete buttons and a month filter, all in plain JavaScript.", []), window(1), "build it", long)).toBeNull();
    let asked = 0;
    const late = { ...driver("", []), copyText: async () => ({ text: ++asked < 2 ? "build it" : long, clipboardRestored: true, how: "button" }) } as unknown as DesktopDriver;
    expect(await copiedReply(late, window(1), "build it", long, 3_000)).toBe(long);
  });

  it("is needed exactly when it holds files, commands or code", () => {
    expect(needsExact("File: src/a.js\nconst a = 1;", [])).toBe(true);
    expect(needsExact('<tool_call>{"name":"Bash"}</tool_call>', [])).toBe(true);
    expect(needsExact("x".repeat(300), [button("Copy code", 1)])).toBe(true);
    expect(needsExact("323", [button("Copy code", 1)])).toBe(false);
  });

  it("is known by its many tiny pieces", () => {
    expect(fragmented(Array.from({ length: 60 }, () => ":"))).toBe(true);
    expect(fragmented(["A normal sentence of an answer."])).toBe(false);
  });
});

describe("an app's mode switch", () => {
  const box: UiaNode = { ...base, id: "in", type: "Edit", name: "Message", value: "", readOnly: false, rect: [0, 300, 400, 380] };
  const mode = (name: string, i: number, selected = false): UiaNode => ({ ...base, id: "m" + i, type: "RadioButton", name, selected, rect: [i * 60, 390, i * 60 + 50, 410] });
  const nodes = [box, mode("Build", 1, true), mode("Plan", 2), mode("Ask", 3), mode("Mission", 4)];
  const app = (pressed: string[]) => ({ snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: [0, 0, 1, 1], nodes, truncated: false, walked: 4 }), invoke: async (_w: unknown, _s: number, id: string) => (pressed.push(id), id) }) as unknown as DesktopDriver;

  it("is the radio group by the message box", () => {
    expect(modeSwitch(nodes).map((n) => n.name)).toEqual(["Build", "Plan", "Ask", "Mission"]);
    expect(modeSwitch([box, mode("Build", 1), mode("Plan", 2)])).toEqual([]);
    expect(modeSwitch([box, mode("Free", 1, true), mode("Upgrade to Pro", 2)])).toEqual([]);
  });

  it("follows the model, and offers planning and self-running modes only when asked for", async () => {
    const asked: string[][] = [];
    const pressed: string[] = [];
    const second = async (_s: string, _q: string, options: string[]) => (asked.push(options), 1);
    expect(await chooseMode(app(pressed), window(1), "build a to-do website", second)).toBe("Ask");
    expect(await chooseMode(app(pressed), window(1), "write a plan for the website", second)).toBe("Plan");
    expect(asked).toEqual([["Build", "Ask"], ["Build", "Plan", "Ask"]]);
    expect(pressed).toEqual(["m3", "m2"]);
  });

  it("never takes a tab that only opens a page for a mode", async () => {
    const tabs = [box, mode("Build", 1, true), mode("Skills", 2)];
    const driver = { snapshot: async () => ({ seq: 1, hwnd: 1, title: "App", rect: [0, 0, 1, 1], nodes: tabs, truncated: false, walked: 3 }), invoke: async () => { throw new Error("pressed"); } } as unknown as DesktopDriver;
    expect(await chooseMode(driver, window(1), "explain a closure", async () => 1)).toBe("Build");
  });

  it("stays as it is when the model gives no answer", async () => {
    const pressed: string[] = [];
    expect(await chooseMode(app(pressed), window(1), "build it", async () => null)).toBe("Build");
    expect(pressed).toEqual([]);
  });
});

describe("buttons that could send", () => {
  it("are never a picker or a project menu beside the message box", () => {
    const box: UiaNode = { ...base, id: "in", type: "Edit", name: "Prompt", rect: [280, 690, 990, 735] };
    const at = (name: string, left: number): UiaNode => ({ ...base, id: name, type: "Button", name, rect: [left, 743, left + 28, 771] });
    const found = sendButtons([box, at("Choose agent", 320), at("C C:", 400), at("C:", 440), at("Select model", 470), at("Open project", 500), at("", 960)], box);
    expect(found.map((b) => b.node.name)).toEqual([""]);
  });

  it("are never a wide toolbar button in the message box's row", () => {
    const box: UiaNode = { ...base, id: "in", type: "Edit", name: "Prompt", rect: [280, 690, 990, 735] };
    const plugins: UiaNode = { ...base, id: "p", type: "Button", name: "Plugins", focusable: true, rect: [1000, 692, 1092, 720] };
    const arrow: UiaNode = { ...base, id: "a", type: "Button", name: "", focusable: true, rect: [1002, 738, 1030, 766] };
    expect(sendButtons([box, plugins], box)).toEqual([]);
    // A small icon at the box's right end still is one.
    expect(sendButtons([box, arrow], box).map((b) => b.node.id)).toEqual(["a"]);
  });
});

describe("an app that has the message but is slow", () => {
  const send = (enabled: boolean): UiaNode => ({ ...button("Send", 1), enabled });

  it("is known by a dead Send button or a Stop button, and left alone", () => {
    expect(looksSubmitting([send(false)])).toBe(true);
    expect(looksSubmitting([button("Stop", 2)])).toBe(true);
    expect(looksSubmitting([send(true)])).toBe(false);
  });

  it("never has its model picker pressed as send", () => {
    const box: UiaNode = { ...base, id: "in", type: "Edit", name: "Prompt", rect: [280, 690, 990, 735] };
    const picker: UiaNode = { ...base, id: "m", type: "Button", name: "DeepSeek V4.1 Flash Free", rect: [320, 743, 480, 771] };
    expect(sendButtons([box, picker], box)).toEqual([]);
  });
});
