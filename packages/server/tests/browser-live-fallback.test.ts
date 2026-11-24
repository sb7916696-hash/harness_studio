/**
 * Opt-in (HARNESS_LIVE_BROWSER=1), real Chromium + real DNS/internet: a domain that does not exist falls back to a DuckDuckGo search
 * instead of failing with "interrupted by another navigation to chrome-error://". CI skips it (no internet needed).
 */
import { describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";

const live = process.env.HARNESS_LIVE_BROWSER === "1";

describe.skipIf(!live)("live: unresolvable domain fallback", () => {
  it("falls back to the search page (or reports a network error), never a navigation race", async () => {
    const browser = new BrowserController();
    try {
      const opened = await browser.open("this-domain-does-not-exist-vci-test.com");
      expect(opened.fellBack).toBe(true);
      expect(opened.kind).toBe("search");
      expect((await browser.status()).url).toContain("duckduckgo.com");
    } finally {
      await browser.close();
    }
  }, 120_000);
});
