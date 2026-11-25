/**
 * The omnibox search chain: an ordered list of search engines opened as normal top-level pages (never in an iframe,
 * never through an undocumented endpoint). After each page loads it is checked for a bot challenge (HTTP 403/418/429,
 * a captcha or "unusual traffic" page, an error-page redirect). An engine that showed one is remembered and skipped for a
 * cooldown and the next engine is tried. A challenge is REPORTED, never solved or bypassed.
 *
 * Live results from this machine are recorded in docs/engineering/live/browser-search-and-fetch.md.
 */
import { detectChallenge, EngineHealth, orderEngines } from "@harness-studio/harness";

export interface SearchEngine {
  id: string;
  label: string;
  /** The documented search page; the query goes in `param`, URL-encoded by URLSearchParams. */
  base: string;
  param: string;
  extra?: Record<string, string>;
  /** CSS selector that matches one result on the engine's results page; used to tell results from a silent block. */
  resultSelector: string;
}

/** Default order. DuckDuckGo first (the product's long-standing default); the rest by how they behaved in live tests. */
export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: "duckduckgo", label: "DuckDuckGo", base: "https://duckduckgo.com/", param: "q", resultSelector: "[data-testid='result'], article[data-nrn='result'], .result" },
  { id: "bing", label: "Bing", base: "https://www.bing.com/search", param: "q", resultSelector: "li.b_algo" },
  { id: "brave", label: "Brave Search", base: "https://search.brave.com/search", param: "q", resultSelector: "#results .snippet, .snippet[data-type='web']" },
  { id: "wikipedia", label: "Wikipedia", base: "https://en.wikipedia.org/w/index.php", param: "search", extra: { fulltext: "1" }, resultSelector: ".mw-search-result, .mw-search-results li" },
  { id: "mojeek", label: "Mojeek", base: "https://www.mojeek.com/search", param: "q", resultSelector: "ul.results-standard li" },
  { id: "startpage", label: "Startpage", base: "https://www.startpage.com/do/search", param: "q", resultSelector: ".result, .w-gl__result" },
  { id: "google", label: "Google", base: "https://www.google.com/search", param: "q", resultSelector: "#search a h3, #rso a h3" },
];

export const SEARCH_ENGINE_IDS: readonly string[] = SEARCH_ENGINES.map((e) => e.id);

export function engineById(id: string): SearchEngine | undefined {
  return SEARCH_ENGINES.find((e) => e.id === id);
}

export function engineSearchUrl(engine: SearchEngine, query: string): string {
  const url = new URL(engine.base);
  url.searchParams.set(engine.param, query);
  for (const [key, value] of Object.entries(engine.extra ?? {})) url.searchParams.set(key, value);
  return url.toString();
}

export interface SearchConfig {
  preferred: string | null;
  disabled: string[];
}

export function normalizeSearchConfig(value: unknown): SearchConfig {
  const v = (value ?? {}) as { preferred?: unknown; disabled?: unknown };
  const preferred = typeof v.preferred === "string" && SEARCH_ENGINE_IDS.includes(v.preferred) ? v.preferred : null;
  const disabled = Array.isArray(v.disabled) ? v.disabled.filter((id): id is string => typeof id === "string" && SEARCH_ENGINE_IDS.includes(id)) : [];
  return { preferred, disabled };
}

/** The engines to try right now, in order. If every engine is disabled the chain still falls back to the default list. */
export function chainOrder(config: SearchConfig): SearchEngine[] {
  const ids = orderEngines(SEARCH_ENGINE_IDS, config.preferred ?? undefined, config.disabled);
  const list = ids.length > 0 ? ids : [...SEARCH_ENGINE_IDS];
  return list.map((id) => engineById(id)!);
}

export interface PageEvidence {
  status: number | null;
  url: string;
  text: string | null;
  resultCount: number | null;
}

/** A short reason when the page is a bot challenge, otherwise null. */
export function challengeOf(evidence: PageEvidence): string | null {
  return detectChallenge({ status: evidence.status, url: evidence.url, text: evidence.text, resultCount: evidence.resultCount });
}

export { EngineHealth };
