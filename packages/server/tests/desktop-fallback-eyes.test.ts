/**
 * The fallback eye and the fallback hand: OCR word boxes turned into clicks, a control that has no
 * invoke pattern still pressed by a click derived from its own rectangle, and every press checked
 * before it is believed. Pure functions over fixtures; no real window, no real mouse.
 */
import { describe, expect, it } from "vitest";
import type { DesktopDriver, DesktopWindow, UiaNode, WindowSnapshot } from "../src/router/desktop/driver.js";
import { ensureHarnessChat } from "../src/router/desktop/harness-chat.js";
import { findInput, findTextOnScreen } from "../src/router/desktop/heuristics.js";

const win: DesktopWindow = { hwnd: 11, pid: 110, title: "App", className: "X", rect: [0, 0, 1200, 800], visible: true, exePath: "C:/fake/app.exe", version: "1" };
const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 } as const;
const node = (id: string, type: string, name: string, extra: Partial<UiaNode> = {}): UiaNode => ({ ...base, id, type, name, rect: [10, 10, 300, 40], ...extra });

describe("findTextOnScreen", () => {
  const words = [
    { text: "New", rect: [100, 200, 140, 220] as [number, number, number, number] },
    { text: "chat", rect: [145, 200, 190, 220] as [number, number, number, number] },
    { text: "Settings", rect: [100, 260, 170, 280] as [number, number, number, number] },
  ];

  it("joins two words of one label into their union rectangle", () => {
    const hit = findTextOnScreen(words, /^new (a )?(chat|conversation)$/i)[0];
    expect(hit).toBeDefined();
    expect(hit!.text).toBe("New chat");
    expect(hit!.rect).toEqual([100, 200, 190, 220]);
    expect(hit!.words).toBe(2);
  });

  it("does not join words from different lines", () => {
    const hits = findTextOnScreen(words, /settings|new settings/i);
    expect(hits.map((h) => h.text)).toEqual(["Settings"]);
  });

  it("finds a single-word label", () => {
    expect(findTextOnScreen(words, /^new$/i)[0]?.text).toBe("New");
  });

  it("returns nothing when the words are not on screen", () => {
    expect(findTextOnScreen(words, /upgrade to pro/i)).toEqual([]);
  });
});

/** A landing screen where the only new-chat affordance is a Pane: no invoke pattern, clickable only by point. */
const PANE_LANDING: UiaNode[] = [
  node("h", "Text", "What can I help with?"),
  node("card", "Pane", "New chat", { focusable: true, rect: [40, 600, 200, 660] }),
];
/** A window whose whole UI is drawn: the tree has a heading only, the tree exposes nothing to press. */
const PAINTED: UiaNode[] = [node("only", "Text", "Welcome back")];
const COMPOSER: UiaNode[] = [node("box", "Edit", "Message", { focusable: true, readOnly: false, automationId: "msg", rect: [50, 500, 900, 560] })];

function fake(script: {
  landing?: UiaNode[];
  afterClick?: UiaNode[];
  /** What OCR reads. */
  words?: Array<{ text: string; rect: [number, number, number, number] }>;
  /** Always show `landing`; only a point click moves on. */
  invokeFails?: boolean;
}) {
  const calls = { invoke: [] as string[], clickPoint: [] as string[], clickAt: [] as Array<[number, number]>, presses: [] as string[] };
  const state = { at: script.landing ?? [] };
  const snap = (): WindowSnapshot => ({ seq: 1, hwnd: 11, title: "App", rect: [0, 0, 1200, 800] as [number, number, number, number], nodes: state.at, truncated: false, walked: state.at.length });
  const driver: DesktopDriver = {
    supported: () => ({ ok: true as const }),
    listWindows: async () => [win],
    ancestors: async () => [],
    foregroundInfo: async () => ({ hwnd: 11, pid: 110, exe: "app" }),
    foreground: async () => ({ ok: true, foreground: { hwnd: 11, pid: 110, exe: "app" } }),
    snapshot: async () => snap(),
    readValue: async () => "",
    insert: async () => ({ method: "value" as const, clipboardRestored: true }),
    clear: async () => true,
    press: async (_w: DesktopWindow, keys: string) => { calls.presses.push(keys); },
    invoke: async (_w: DesktopWindow, _s: number, id: string) => {
      calls.invoke.push(id);
      if (script.invokeFails === true) throw new Error("REFUSED: the control cannot be invoked");
      if (script.afterClick !== undefined) state.at = script.afterClick;
      return id;
    },
    clickPoint: async (_w: DesktopWindow, _s: number, id: string) => {
      calls.clickPoint.push(id);
      if (script.afterClick !== undefined) state.at = script.afterClick;
      return id;
    },
    clickAt: async (_w: DesktopWindow, point: [number, number]) => {
      calls.clickAt.push(point);
      if (script.afterClick !== undefined) state.at = script.afterClick;
    },
    ocrWindow: async () => ({ lines: (script.words ?? []).map((w) => w.text), language: "en", ...(script.words !== undefined ? { words: script.words } : {}) }),
    abort() {},
    close() {},
  };
  return { driver, calls };
}

describe("ensureHarnessChat fallbacks", () => {
  it("clicks a Pane new-chat card that has no invoke pattern", async () => {
    const { driver, calls } = fake({ landing: PANE_LANDING, afterClick: COMPOSER, invokeFails: true });
    const chat = await ensureHarnessChat(driver, win, null, { settleMs: 0 });
    expect(chat.state).toBe("new");
    expect(calls.invoke).toContain("card");
    expect(calls.clickPoint).toContain("card");
  });

  it("clicks the OCR box of a new-chat label when the tree has nothing to press", async () => {
    const { driver, calls } = fake({
      landing: PAINTED,
      afterClick: COMPOSER,
      words: [
        { text: "New", rect: [100, 700, 140, 720] },
        { text: "chat", rect: [145, 700, 190, 720] },
      ],
    });
    const chat = await ensureHarnessChat(driver, win, null, { settleMs: 0 });
    expect(chat.state).toBe("new");
    expect(calls.clickAt).toEqual([[145, 710]]);
  });

  it("still reports lost when OCR sees no way forward either", async () => {
    const { driver } = fake({ landing: PAINTED, words: [{ text: "Welcome", rect: [10, 10, 90, 30] }] });
    const chat = await ensureHarnessChat(driver, win, null, { settleMs: 0 });
    expect(chat.state).toBe("lost");
  });
});

describe("findInput with pattern hints", () => {
  it("accepts a composer Document that only has a text pattern", () => {
    const found = findInput([node("page", "Document", "", { focusable: true, rect: [0, 0, 1200, 800] }), node("ed", "Document", "", { focusable: true, className: "ProseMirror", patterns: ["text"], rect: [100, 600, 900, 700] })]);
    expect(found?.node.id).toBe("ed");
  });
});
