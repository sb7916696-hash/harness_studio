/**
 * A window that has only just opened: Gemini's composer mounted late and dropped the text typed before it was
 * ready, and some apps show their Send control only once the box is ready. The message must wait for the box,
 * be typed again if it was lost, and wait for the Send button instead of giving up on the first look.
 * Scripted fake driver; no real window.
 */
import { describe, expect, it } from "vitest";
import type { DesktopWindow, UiaNode } from "../src/router/desktop/index.js";
import { converse, type Timing } from "../src/router/desktop/calibrate.js";
import type { DesktopDriver } from "../src/router/desktop/driver.js";

const window: DesktopWindow = { hwnd: 3, pid: 30, title: "Loading chat", className: "X", rect: [0, 0, 1000, 800], visible: true, exePath: "C:/fake/app.exe", version: "1" };
const base = { automationId: "", className: "", focusable: false, enabled: true, offscreen: false, depth: 1 } as const;
const quick: Timing = { pollMs: 10, quietMs: 50, replyTimeoutMs: 1500, settleMs: 0 };
const PROMPT = "Reply with exactly one word: PONG";

/** A chat window whose first inserted draft is thrown away by a late re-render, and whose Send button is late. */
function lateApp(opts: { dropFirstDraft: boolean; lateSendButton: boolean; noticesOnlyKeys?: boolean; missesFirstText?: boolean }) {
  let noticed = opts.noticesOnlyKeys !== true && opts.missesFirstText !== true;
  let nudges = 0;
  let value = "";
  const lines = ["How can I help today?"];
  let inserts = 0;
  let drops = 0;
  let looks = 0;
  let sending = false;
  const driver = {
    // Windows keeps another window in front: only the app's own controls are used.
    foregroundInfo: async () => ({ hwnd: 3, pid: 30, exe: "app" }),
    foreground: async () => ({ ok: false, foreground: { hwnd: 2, pid: 2, exe: "other" } }),
    ancestors: async () => [{ pid: 1, exe: "node.exe" }],
    snapshot: async () => {
      looks++;
      const text = lines.map((l, i): UiaNode => ({ ...base, id: "t" + i, type: "Text", name: l, rect: [10, 100 + i * 20, 900, 118 + i * 20] }));
      const nodes: UiaNode[] = [...text, { ...base, id: "in", type: "Edit", name: "Message", value, readOnly: false, focusable: true, rect: [10, 600, 800, 700] }];
      // The Send control mounts a few looks after the window appears.
      if ((!opts.lateSendButton || looks > 4) && noticed) nodes.push({ ...base, id: "send", type: "Button", name: "Send", focusable: true, rect: [810, 660, 880, 700] });
      return { seq: looks, hwnd: 3, title: "Loading chat", rect: [0, 0, 1000, 800] as [number, number, number, number], nodes, truncated: false, walked: nodes.length };
    },
    // The app re-renders right after the first insert and drops the draft it had taken.
    readValue: async () => {
      if (opts.dropFirstDraft && inserts === 1 && drops === 0) {
        drops++;
        value = "";
        return "";
      }
      return value;
    },
    insert: async (_w: unknown, _s: number, _i: string, text: string) => {
      inserts++;
      value = text;
      if (opts.missesFirstText === true && inserts > 1) noticed = true;
      return { method: "value" as const, clipboardRestored: true };
    },
    nudge: async () => { nudges++; if (opts.noticesOnlyKeys === true) noticed = true; return opts.noticesOnlyKeys === true; },
    clear: async () => ((value = ""), true),
    // Enter does nothing here (as in some web apps while they load); only the Send button works.
    press: async () => undefined,
    invoke: async () => {
      if (value === "") return "Send";
      sending = true;
      lines.push(value);
      value = "";
      setTimeout(() => lines.push("PONG"), 20);
      return "Send";
    },
  } as unknown as DesktopDriver;
  return { driver, inserts: () => inserts, nudges: () => nudges, sending: () => sending };
}

describe("a composer that is still loading", () => {
  it("types the prompt again when a late re-render dropped it, then sends it", async () => {
    const app = lateApp({ dropFirstDraft: true, lateSendButton: false });
    const got = await converse(app.driver, window, PROMPT, { timing: quick });
    expect(got.reply).toContain("PONG");
    expect(app.inserts()).toBe(2);
    expect(app.sending()).toBe(true);
  }, 15_000);

  it("waits for the Send control to appear instead of failing on the first look", async () => {
    const app = lateApp({ dropFirstDraft: false, lateSendButton: true });
    const got = await converse(app.driver, window, PROMPT, { timing: quick });
    expect(got.reply).toContain("PONG");
    expect(app.inserts()).toBe(1);
  }, 15_000);

  const known = { input: { type: "Edit", automationId: "", name: "Message", className: "", multiline: true }, insert: "value", send: { method: "button", button: { name: "Send", automationId: "" } }, quietMs: 50 };
  it("sends one key to an app that notices its text only then (Freebuff), without typing it twice", async () => {
    const app = lateApp({ dropFirstDraft: false, lateSendButton: false, noticesOnlyKeys: true });
    const got = await converse(app.driver, window, PROMPT, { timing: quick, profile: known as never });
    expect(got.reply).toContain("PONG");
    expect([app.inserts(), app.nudges()]).toEqual([1, 1]);
  }, 15_000);
  it("puts the text in again when the app was not listening yet", async () => {
    const app = lateApp({ dropFirstDraft: false, lateSendButton: false, missesFirstText: true });
    const got = await converse(app.driver, window, PROMPT, { timing: quick, profile: known as never });
    expect(got.reply).toContain("PONG");
    expect(app.inserts()).toBe(2);
  }, 15_000);
});
