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
      expect(opened.engine).toBeTruthy(); // whichever engine of the chain answered (DuckDuckGo may show a bot check headless)
    } finally {
      await browser.close();
    }
  }, 120_000);
});

describe.skipIf(!live)("live: search engine chain in real headless Chromium", () => {
  it("gets real results from some engine and names it; challenge engines are skipped, not bypassed", async () => {
    const browser = new BrowserController();
    try {
      const opened = await browser.open("open source web browser");
      console.log("LIVE-CHAIN", JSON.stringify({ engine: opened.engine, skipped: opened.skipped, challenge: opened.challenge, url: (await browser.status()).url }));
      expect(opened.challenge).toBe(false);
      expect(opened.engine).toBeTruthy();
    } finally {
      await browser.close();
    }
  }, 180_000);
});
