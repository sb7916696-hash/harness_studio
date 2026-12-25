/** Fixes found by the real-app live run (docs/engineering/live/real-desktop-live-results.md). Pure: no process, no window. */
import { describe, expect, it } from "vitest";
import { contentLines, extractReply, findInput, LIMIT_TEXT, looksBusy, TRANSIENT_STATUS } from "../src/router/desktop/heuristics.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/driver.js";
import { humanLikeAsk } from "../src/router/desktop/human-like.js";

const node = (type: string, name: string): UiaNode => ({ id: "e1", type, name, automationId: "", className: "", rect: [0, 0, 10, 10], focusable: false, enabled: true, offscreen: false, depth: 1 });

describe("real-app live fixes (unit)", () => {
  it("the app's own gauge under the answer (32%) is not part of it; a percentage that is the answer is", () => {
    const read = (...lines: string[]) => extractReply(["Hello"], ["Hello", "what is 17 + 25", ...lines], "what is 17 + 25", new Set()).text;
    expect(read("42", "32%")).toBe("42");
    expect(read("32%")).toBe("32%");
    expect(read("The share is:", "32%")).toBe("The share is:\n32%");
  });

  it("a transient status line ('Starting chat', 'Thinking') is progress, not the reply", () => {
    expect(TRANSIENT_STATUS.test("Starting chat")).toBe(true);
    expect(TRANSIENT_STATUS.test("Thinking...")).toBe(true);
    expect(TRANSIENT_STATUS.test("Starting chat is great")).toBe(false);
    // The app was not sure its server had the message yet: what it said then was taken for the answer.
    const checking = extractReply(["What should we work on?"], ["What should we work on?", "hello", "Checking delivery \u00b7 server didn't answer in time"], "hello", new Set());
    expect(checking?.text ?? "").toBe("");
    for (const about of ["Freebuff 0.0.212 installs when idle Waiting for work to finish.", "Update ready", "Restart to update"]) {
      expect(extractReply(["What should we work on?"], ["What should we work on?", "hello", about], "hello", new Set())?.text ?? "").toBe("");
    }
    expect(extractReply(["What should we work on?"], ["What should we work on?", "hello", "Node 22.1 is the newest version."], "hello", new Set())?.text).toBe("Node 22.1 is the newest version.");
    const r = extractReply(["What should we work on?"], ["What should we work on?", "hello", "Starting chat\nStarting chat"], "hello", new Set());
    expect(r.text).toBe("");
    expect(looksBusy([node("Text", "Thinking\nThinking")])).toBe(true);
    expect(looksBusy([node("Text", "Thinking about your question in depth")])).toBe(false);
  });
  it("a used-up limit message is recognised, an ordinary answer is not", () => {
    expect(LIMIT_TEXT.test("You've used today's free messages. They reset at Nov 20")).toBe(true);
    expect(LIMIT_TEXT.test("Rate limit reached")).toBe(true);
    expect(LIMIT_TEXT.test("ok")).toBe(false);
    expect(LIMIT_TEXT.test("Reply with the single word ok")).toBe(false);
  });
});

describe("real-app live fixes: safety and honest labels (mock driver)", () => {
  const field = (name: string, height: number): UiaNode => ({ ...node("Edit", name), focusable: true, readOnly: false, rect: [0, 0, 300, height] });
  const win = (className: string, hwnd: number): DesktopWindow => ({ hwnd, pid: 1, title: "App", className, rect: [0, 0, 800, 600], visible: true, exePath: "app.exe", version: "" });

  it("never picks a sign-in form's single-line field as the message box", () => {
    expect(findInput([field("Enter your email", 24)])).toBeNull();
    expect(findInput([field("API key", 24)])).toBeNull();
    expect(findInput([field("Ask about your email", 60)])).not.toBeNull();
  });

  it("a box that already holds text is refused without bringing the window forward", async () => {
    let foregrounded = 0;
    const driver = {
      supported: () => ({ ok: true, reason: "" }),
      foregroundInfo: async () => ({ hwnd: 9, exe: "other", pid: 9 }),
      foreground: async () => { foregrounded++; return { ok: true, foreground: { hwnd: 1, exe: "app", pid: 1 } }; },
      snapshot: async () => ({ seq: 1, title: "App", truncated: false, nodes: [field("Message", 60)] }),
      insert: async () => { throw new DesktopDriverError("NOT_EMPTY", "the message box already holds text; it is not overwritten"); },
    } as unknown as DesktopDriver;
    const r = await humanLikeAsk(driver, win("Edit", 1), "hello");
    expect(r).toMatchObject({ ok: false, failure: "refused", mode: null });
    expect(foregrounded).toBe(0);
  });

  it("a toolkit that comes forward on a background value set gets the previous window put back, and the mode says so", async () => {
    let front = 9;
    const other = { ...win("Other", 9), pid: 9 };
    const driver = {
      supported: () => ({ ok: true, reason: "" }),
      foregroundInfo: async () => ({ hwnd: front, exe: "x", pid: front }),
      foreground: async (w: DesktopWindow) => { front = w.hwnd; return { ok: true, foreground: { hwnd: front, exe: "x", pid: front } }; },
      listWindows: async () => [other],
      snapshot: async () => ({ seq: 1, title: "App", truncated: false, nodes: [field("Message", 60), { ...node("Button", "Send"), id: "e2", focusable: true }, node("Text", "Welcome")] }),
      insert: async () => { front = 1; return { method: "value", clipboardRestored: true }; },
      invoke: async () => "invoke",
      readValue: async () => "",
    } as unknown as DesktopDriver;
    const r = await humanLikeAsk(driver, win("Edit", 1), "hello", { timing: { pollMs: 50, quietMs: 50, replyTimeoutMs: 200 } });
    expect(r).toMatchObject({ ok: false, failure: "no-reply", mode: "brief-foreground", foregroundRestored: true });
    expect(front).toBe(9);
  });

  it("a reply read from a DevTools page is labelled cdp, not uia", async () => {
    let sent = false;
    const driver = {
      supported: () => ({ ok: true, reason: "" }),
      foregroundInfo: async () => ({ hwnd: 9, exe: "other", pid: 9 }),
      snapshot: async () => ({ seq: 1, title: "App", truncated: false, nodes: [field("Message", 60), { ...node("Button", "Send"), id: "e2", focusable: true }, node("Text", "Welcome"), ...(sent ? [{ ...node("Text", "ok"), id: "e3" }] : [])] }),
      insert: async () => ({ method: "value", clipboardRestored: true }),
      invoke: async () => { sent = true; return "invoke"; },
      readValue: async () => (sent ? "" : "hello"),
    } as unknown as DesktopDriver;
    const r = await humanLikeAsk(driver, win("Chrome_CDP", 7_000_000_000_001), "hello", { timing: { pollMs: 50, quietMs: 100, replyTimeoutMs: 5000 } });
    expect(r).toMatchObject({ ok: true, readVia: "cdp", mode: "background" });
    expect(r.detail).toContain("DevTools");
  });
});

describe("an agent app at work (as Antigravity shows it)", () => {
  const put = (type: string, name: string, rect: [number, number, number, number]): UiaNode => ({ ...node(type, name), id: name + rect[1], rect });
  const chat = (...more: UiaNode[]) => [put("Text", "What is 21 * 13?", [549, 82, 1134, 200]), put("Text", "just now", [1034, 223, 1089, 239]), put("Button", "Copy", [1095, 219, 1119, 243]), ...more, { ...put("Edit", "Message input", [386, 698, 1144, 738]), focusable: true }];

  it("is busy while it says so to a screen reader, or offers to cancel with a key", () => {
    expect(looksBusy(chat(put("Text", "Agent working", [381, 249, 382, 250])))).toBe(true);
    expect(looksBusy(chat(put("Button", "Cancel (Ctrl+D)", [1114, 740, 1142, 768])))).toBe(true);
    expect(looksBusy(chat(put("Button", "Cancel", [1114, 740, 1142, 768]), put("Text", "273", [389, 253, 441, 276])))).toBe(false);
  });

  it("never takes the age of a message for the answer", () => {
    expect(contentLines(chat(put("Text", "273", [389, 253, 441, 276])))).toEqual(["What is 21 * 13?", "273"]);
    expect(contentLines(chat(put("Text", "2m", [1040, 300, 1060, 316]), put("Button", "Copy", [1065, 298, 1085, 318])))).toEqual(["What is 21 * 13?"]);
    // The same words with no button beside them are something the chat said.
    expect(contentLines(chat(put("Text", "5 min", [389, 253, 441, 276])))).toEqual(["What is 21 * 13?", "5 min"]);
  });
});
