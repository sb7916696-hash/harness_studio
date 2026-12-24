/** Harness-Studio's own results page, which address goes where, and engines that answer about something else. */
import { afterEach, describe, expect, it } from "vitest";
import { BrowserController } from "../src/browser/controller.js";
import { siteSearch } from "../src/browser/omnibox.js";
import { answersQuery } from "../src/browser/search-engines.js";
import { resultsPage, SearchPages } from "../src/browser/search-page.js";

const HIT = { title: "Centering <in> CSS", url: "https://developer.example.org/css?a=1&b=2", snippet: "Use flex & grid." };
let pages: SearchPages | null = null;
let controller: BrowserController | null = null;
afterEach(async () => {
  pages?.close();
  await controller?.close();
  pages = controller = null;
});

describe("the results page", () => {
  it("shows the results as links, with everything from the web as text", () => {
    const html = resultsPage('"><script>x</script>', [HIT, { title: "bad", url: "javascript:alert(1)", snippet: "" }]);
    expect(html).toContain('href="https://developer.example.org/css?a=1&#38;b=2"');
    expect(html).toContain("Centering &#60;in&#62; CSS");
    expect(html).not.toMatch(/<script|javascript:/);
  });

  it("is served only at its own address, and searches the words typed on it", async () => {
    const asked: string[] = [];
    pages = new SearchPages(async (q) => { asked.push(q); return [HIT]; });
    const address = (await pages.addressFor("center a div"))!;
    const page = await fetch(address);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).toContain("developer.example.org");
    expect(asked).toEqual(["center a div"]);
    await fetch(address.replace(/q=.*/, "q=other+words"));
    expect(asked).toEqual(["center a div", "other words"]);
    expect((await fetch(new URL("/?q=x", address))).status).toBe(404);
    expect(asked).toHaveLength(2);
  });

  it("is not used when the search gave nothing", async () => {
    pages = new SearchPages(async () => null);
    expect(await pages.addressFor("x")).toBeNull();
    pages = new SearchPages(async () => []);
    expect(await pages.addressFor("x")).toBeNull();
  });
});

describe("where words go", () => {
  it.each([
    ["youtube lofi music", "lofi%20music"],
    ["lofi music on youtube", "lofi%20music"],
    ["lofi music youtube", "lofi%20music"],
    ["search youtube for c++ basics", "c%2B%2B%20basics"],
  ])("%s", (typed, words) => {
    expect(siteSearch(typed)).toBe("https://www.youtube.com/results?search_query=" + words);
  });
  it("leaves other words alone", () => {
    for (const typed of ["youtube", "how to center a div", "github harness"]) expect(siteSearch(typed)).toBeNull();
  });

  const open = async (typed: string, found: Record<string, string>) => {
    const visited: string[] = [];
    controller = new BrowserController();
    (controller as unknown as { page: unknown }).page = {
      goto: async (url: string) => { visited.push(url); return { status: () => 200 }; },
      url: () => visited.at(-1) ?? "", title: async () => "", close: async () => undefined, waitForSelector: async () => undefined,
      evaluate: async () => ({ text: "results", count: 5, found: found[new URL(visited.at(-1)!).hostname] ?? "" }),
    };
    return { opened: await controller.open(typed), visited };
  };

  it("an engine that answers about something else is passed over", async () => {
    const { opened } = await open("center div css", { "www.bing.com": "Google India IMDb Discord", "search.brave.com": "How to center a div with CSS" });
    expect(opened).toMatchObject({ engine: "brave", challenge: false, skipped: [{ engine: "bing", reason: "results about something else" }] });
    expect(answersQuery("tamil songs 2026", "New Tamil song list")).toBe(true);
    expect(answersQuery("how to", "anything")).toBe(true);
  });
});
