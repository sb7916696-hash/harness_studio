/** Getting past an app's own screens to its message box. In-memory app (mock). */
import { describe, expect, it } from "vitest";
import { forwardControls, unblockApp } from "../src/router/desktop/app-assistant.js";
import { brainChoice } from "../src/router/desktop/brain-choice.js";
import { resolveStarter } from "../src/router/desktop/index.js";
import { copiedReply, fragmented } from "../src/router/desktop/reply-readers.js";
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

  it("is known by its many tiny pieces", () => {
    expect(fragmented(Array.from({ length: 60 }, () => ":"))).toBe(true);
    expect(fragmented(["A normal sentence of an answer."])).toBe(false);
  });
});
