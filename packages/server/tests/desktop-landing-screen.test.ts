/**
 * A window that shows "select a chat" instead of a message box: what the harness decides,
 * and that it no longer ends in a dead "no message box found".
 * Pure functions and a scripted fake driver; no real window, no Chromium.
 */
import { describe, expect, it } from "vitest";
import type { DesktopWindow, UiaNode } from "../src/router/desktop/index.js";
import { ensureHarnessChat } from "../src/router/desktop/harness-chat.js";
import { classifyScreen, findInput } from "../src/router/desktop/heuristics.js";
import type { DesktopDriver } from "../src/router/desktop/driver.js";

const win: DesktopWindow = {
  hwnd: 7,
  pid: 70,
  title: "Chat app",
  className: "X",
  rect: [0, 0, 1200, 800],
  visible: true,
  exePath: "C:/fake/app.exe",
  version: "1",
};

const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 } as const;
const node = (id: string, type: string, name: string, extra: Partial<UiaNode> = {}): UiaNode => ({
  ...base,
  id,
  type: type as UiaNode["type"],
  name,
  rect: [10, 10, 300, 40],
  ...extra,
});

/** The landing screen: a heading, suggestions and a "New chat" card, and no message box at all. */
const LANDING: UiaNode[] = [
  node("h", "Text", "What can I help with?"),
  node("s1", "Button", "Write a story"),
  node("s2", "Button", "Summarise a document"),
  node("new", "Button", "New chat", { focusable: true, rect: [10, 700, 120, 740] }),
];

/** A web chat app whose composer is a `contenteditable` Document: TextPattern only, so `readOnly` is absent. */
const EDITABLE_COMPOSER: UiaNode[] = [
  node("page", "Document", "", { focusable: true, rect: [0, 0, 1200, 800] }),
  node("composer", "Document", "", { focusable: true, className: "ProseMirror", rect: [200, 600, 1000, 700] }),
  node("send", "Button", "Send", { focusable: true, rect: [1010, 660, 1080, 700] }),
];

describe("classifyScreen", () => {
  it("calls a window with no message box a landing screen, not ready and not loading", () => {
    const screen = classifyScreen(LANDING);
    expect(screen.kind).toBe("landing");
    expect(screen.evidence.join(" ")).toContain("new chat");
  });

  it("calls a window with a message box a chat", () => {
    expect(classifyScreen(EDITABLE_COMPOSER).kind).toBe("chat");
  });

  it("does not treat a splash text as a landing screen", () => {
    expect(classifyScreen([node("t", "Text", "Connecting to your workspace…")]).kind).toBe("loading");
  });
});

describe("findInput with a contenteditable composer", () => {
  it("accepts the editor Document and rejects the page Document above it", () => {
    const found = findInput(EDITABLE_COMPOSER);
    expect(found?.node.id).toBe("composer");
    expect(found?.multiline).toBe(true);
  });

  it("still refuses a page Document when nothing looks like a composer", () => {
    expect(findInput([node("page", "Document", "", { focusable: true, rect: [0, 0, 1200, 800] })])).toBeNull();
  });
});

describe("ensureHarnessChat on a landing screen", () => {
  function driver(script: { landingThenInput?: boolean }) {
    const state = { landing: true, presses: [] as string[] };
    const fake: DesktopDriver = {
      supported: () => ({ ok: true as const }),
      listWindows: async () => [win],
      ancestors: async () => [],
      foregroundInfo: async () => ({ hwnd: 7, pid: 70, exe: "app" }),
      foreground: async () => ({ ok: true, foreground: { hwnd: 7, pid: 70, exe: "app" } }),
      snapshot: async () =>
        script.landingThenInput === true && !state.landing
          ? { seq: 9, hwnd: 7, title: "Chat app", rect: [0, 0, 1200, 800] as [number, number, number, number], nodes: EDITABLE_COMPOSER, truncated: false, walked: 3 }
          : { seq: 8, hwnd: 7, title: "Chat app", rect: [0, 0, 1200, 800] as [number, number, number, number], nodes: LANDING, truncated: false, walked: 4 },
      readValue: async () => "",
      insert: async () => ({ method: "value" as const, clipboardRestored: true }),
      clear: async () => true,
      press: async (_w: DesktopWindow, keys: string) => {
        state.presses.push(keys);
        if (script.landingThenInput === true) state.landing = false;
      },
      invoke: async () => "x",
      expand: async () => "x",
      abort() {},
      close() {},
    };
    return { fake, state };
  }

  it("reports lost when no route opens a message box, instead of claiming a chat is open", async () => {
    const { fake, state } = driver({});
    const chat = await ensureHarnessChat(fake, win, null, { settleMs: 0, newChatShortcut: "ctrl+shift+o" });
    expect(chat.state).toBe("lost");
    expect(state.presses.length).toBeGreaterThan(0); // the ladder was tried
  });

  it("reports new once a shortcut brings a message box on screen", async () => {
    const { fake } = driver({ landingThenInput: true });
    const chat = await ensureHarnessChat(fake, win, null, { settleMs: 0, newChatShortcut: "ctrl+shift+o" });
    expect(chat.state).toBe("new");
  });
});
