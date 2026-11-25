/** Fixes found by the real-app live run (docs/engineering/live/real-desktop-live-results.md). Pure: no process, no window. */
import { describe, expect, it } from "vitest";
import { extractReply, LIMIT_TEXT, looksBusy, TRANSIENT_STATUS } from "../src/router/desktop/heuristics.js";
import type { UiaNode } from "../src/router/desktop/driver.js";

const node = (type: string, name: string): UiaNode => ({ id: "e1", type, name, automationId: "", className: "", rect: [0, 0, 10, 10], focusable: false, enabled: true, offscreen: false, depth: 1 });

describe("real-app live fixes (unit)", () => {
  it("a transient status line ('Starting chat', 'Thinking') is progress, not the reply", () => {
    expect(TRANSIENT_STATUS.test("Starting chat")).toBe(true);
    expect(TRANSIENT_STATUS.test("Thinking...")).toBe(true);
    expect(TRANSIENT_STATUS.test("Starting chat is great")).toBe(false);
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
