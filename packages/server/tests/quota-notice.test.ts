/** An app that says its allowance is used up has not answered, in whatever words it says so: the router then moves on. */
import { describe, expect, it } from "vitest";
import { classifyUnavailable, isErrorNotice, isQuotaNotice } from "../src/router/availability.js";
import { limitKind } from "../src/router/desktop/desktop-agent.js";
import { refusalLine } from "../src/router/desktop/heuristics.js";

const SAID = [
  "Your free quota is finished", "Your Universal Router free quota was finished!", "Free quota finished. Upgrade to continue.", "You've reached your free limit for this model",
  "You have used up your free quota", "Your quota has run out", "You’re out of free messages until 5 PM", "Daily quota finished", "You've hit your limit · resets 3pm",
  "No more free credits left", "You have reached the limit of your free plan", "Your free trial has ended", "Your free session is over", "Quota exhausted, resets in 4h",
];

describe("a used-up allowance in an app's own words", () => {
  it.each(SAID)("%s", (text) => {
    expect(isErrorNotice(text)).toBe(true);
    expect(refusalLine([text])).toBe(text);
    expect(["QUOTA_EXHAUSTED", "BILLING_REQUIRED"]).toContain(classifyUnavailable({ detail: "the app refused to answer: its window says \"" + text + "\"" })?.state);
  });

  it("a window that refuses to answer is out of its allowance, unless it only wants a slower pace", () => {
    const state = (text: string) => {
      const detail = "the app refused to answer: its window says \"" + text + "\" (a limit or payment is needed; nothing more was sent)";
      return classifyUnavailable({ kind: limitKind(detail), detail })?.state;
    };
    for (const text of ["You've used today's free messages", "Message limit reached", "Upgrade to continue"]) expect(state(text), text).toBe("QUOTA_EXHAUSTED");
    expect(state("Too many requests")).toBe("RATE_LIMITED");
  });

  it("another limit (speed, length, file size) does not send the app to rest for hours", () => {
    for (const text of ["Rate limit exceeded. Upgrade your plan or try again in 20s", "Rate limit reached for your plan. Please try again in 12 seconds", "Your request exceeded the context limit of this model",
      "Context limit reached. Start a new chat to free up space", "You have reached the maximum length of this chat, limit reached", "Your message exceeded the character limit", "Your file exceeded the upload limit"]) {
      expect(isQuotaNotice(text), text).toBe(false);
      expect(classifyUnavailable({ detail: text })?.state, text).not.toBe("QUOTA_EXHAUSTED");
    }
    expect(classifyUnavailable({ detail: "Rate limit exceeded. Upgrade your plan or try again in 20s", status: 429 })?.state).toBe("RATE_LIMITED");
  });

  it("an answer that talks about limits is an answer", () => {
    for (const text of ["The limiter returns 429 when the limit is reached.", "42", "Set `quota` to 10; when your quota is exceeded the call throws.", "You can add a page for the plan in src/plan.ts.", "The loop is over when the list is finished."]) expect(isQuotaNotice(text), text).toBe(false);
    const long = ["Here is how your app should behave.", "x".repeat(700), "When your quota has run out, show a page."];
    expect(refusalLine(long)).toBeNull();
  });
});
