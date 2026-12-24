/**
 * Harness-Studio's own page of search results. The search engines show an automated browser a bot check or made-up results, so the
 * words are searched the way the WebSearch tool does it (openly, as Harness-Studio) and the answer is shown as a plain page with links.
 * The page comes from a small server on this computer only, at an address no website can guess; it holds no script.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SearchResult } from "@harness-studio/harness";

export type WebSearch = (query: string, signal: AbortSignal) => Promise<SearchResult[] | null>;

const KEEP_MS = 10 * 60_000;
const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const isWeb = (url: string): boolean => /^https?:\/\/[^/]/i.test(url);

/** The same words on sites that have a search of their own. */
const ELSEWHERE: readonly [string, (q: string) => string][] = [
  ["YouTube", (q) => "https://www.youtube.com/results?search_query=" + q],
  ["Wikipedia", (q) => "https://en.wikipedia.org/w/index.php?fulltext=1&ns0=1&search=" + q],
  ["GitHub", (q) => "https://github.com/search?type=repositories&q=" + q],
  ["Bing", (q) => "https://www.bing.com/search?q=" + q],
];

export function resultsPage(query: string, results: readonly SearchResult[] | null): string {
  const q = encodeURIComponent(query);
  const shown = (results ?? []).filter((r) => isWeb(r.url));
  const list = shown.map((r) => {
    const address = r.url.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/\/$/, "");
    return `<article><cite>${escape(address.slice(0, 90))}</cite><h2><a href="${escape(r.url)}">${escape(r.title)}</a></h2><p>${escape(r.snippet)}</p></article>`;
  });
  const none = results === null ? "The search did not answer. Try again in a moment, or search on one of these sites." : "Nothing was found for these words.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(query)} - Search</title><style>
body{font:15px/1.5 system-ui,sans-serif;color:#1f2328;background:#fff;margin:0;padding:22px max(24px,6vw) 60px}
form{display:flex;gap:8px;max-width:680px}input{flex:1;font:inherit;padding:9px 14px;border:1px solid #c9cfd6;border-radius:8px}
button{font:inherit;padding:9px 18px;border:0;border-radius:8px;background:#1f2328;color:#fff;cursor:pointer}
nav{margin:14px 0 22px;color:#59636e}nav a{margin-left:12px}a{color:#0b57d0;text-decoration:none}a:hover{text-decoration:underline}
article{max-width:680px;margin:0 0 24px}h2{font-size:19px;font-weight:500;margin:1px 0 3px}cite{font-style:normal;font-size:13px;color:#59636e}p{margin:0;color:#3d444d}
</style></head><body><form action="" method="get"><input name="q" value="${escape(query)}" aria-label="Search" autocomplete="off"><button>Search</button></form>
<nav>Search on ${ELSEWHERE.map(([name, url]) => `<a href="${escape(url(q))}">${name}</a>`).join("")}</nav>
<main>${list.length > 0 ? list.join("\n") : "<p>" + none + "</p>"}</main></body></html>`;
}

export class SearchPages {
  private server: http.Server | null = null;
  private readonly secret = "/search-" + crypto.randomBytes(12).toString("hex") + "/";
  private readonly found = new Map<string, { at: number; results: SearchResult[] }>();

  constructor(private readonly search: WebSearch) {}

  /** The address of the results for these words; null when the search gave nothing, so that something else can be tried. */
  async addressFor(query: string): Promise<string | null> {
    if ((await this.results(query))?.length === 0 || !this.found.has(query)) return null;
    const port = await this.listen();
    return "http://127.0.0.1:" + port + this.secret + "?q=" + encodeURIComponent(query);
  }

  private async results(query: string): Promise<SearchResult[] | null> {
    const known = this.found.get(query);
    if (known !== undefined && Date.now() - known.at < KEEP_MS) return known.results;
    this.found.delete(query);
    const results = await this.search(query, AbortSignal.timeout(12_000)).catch(() => null);
    if (results !== null && results.length > 0) {
      this.found.set(query, { at: Date.now(), results });
      if (this.found.size > 50) this.found.delete(this.found.keys().next().value!);
    }
    return results;
  }

  private async listen(): Promise<number> {
    if (this.server === null) {
      const server = http.createServer((request, response) => void this.answer(request, response));
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      server.unref();
      this.server = server;
    }
    return (this.server.address() as AddressInfo).port;
  }

  private async answer(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const query = (url.searchParams.get("q") ?? "").trim().slice(0, 400);
    if (request.method !== "GET" || url.pathname !== this.secret || !/^127\.0\.0\.1:\d+$/.test(request.headers.host ?? "")) {
      response.writeHead(404).end();
      return;
    }
    const results = query === "" ? [] : await this.results(query);
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    response.end(resultsPage(query, results));
  }

  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
  }
}
