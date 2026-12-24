/**
 * The omnibox search chain: an ordered list of search engines opened as normal top-level pages (never in an iframe,
 * never through an undocumented endpoint). After each page loads it is checked for a bot challenge (HTTP 403/418/429,
 * a captcha or "unusual traffic" page, an error-page redirect). An engine that showed one is remembered and skipped for a
 * cooldown and the next engine is tried. A challenge is REPORTED, never solved or bypassed.
 *
 * No engine is filtered by subject: any site a user asks for, or a result they click, is opened as-is. Adult sites are
 * ordinary websites here; only non-web schemes and cloud-metadata hosts are refused (controller.ts).
 *
 * Live results from this machine are recorded in docs/engineering/live/browser-search-and-fetch.md.
 */
import { detectChallenge, EngineHealth } from "@harness-studio/harness";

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

/**
 * Default order. Bing is first because its no-JavaScript results page renders in the harness browser;
 * the rest follow by how reliably each answered in live tests. DuckDuckGo's HTML endpoint is kept as a
 * fallback, not the first choice: its scripted page often shows an error when signed out.
 */
export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: "bing", label: "Bing", base: "https://www.bing.com/search", param: "q", extra: { form: "QBLH" }, resultSelector: "#b_results li.b_algo, ol#b_results > li.b_algo" },
  { id: "brave", label: "Brave Search", base: "https://search.brave.com/search", param: "q", resultSelector: "#results .snippet, .snippet[data-type='web']" },
  { id: "duckduckgo", label: "DuckDuckGo", base: "https://html.duckduckgo.com/html/", param: "q", resultSelector: ".result, .results .result__body" },
  { id: "mojeek", label: "Mojeek", base: "https://www.mojeek.com/search", param: "q", resultSelector: "ul.results-standard > li, .results-standard .result" },
];

/** The engine tried first when the user has not chosen one. */
export const DEFAULT_ENGINE_ID = "bing";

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

/** Only known engines are kept; the preferred one moves to the front. */
export function normalizeSearchConfig(value: unknown): SearchConfig {
  const v = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const preferred = typeof v.preferred === "string" && SEARCH_ENGINE_IDS.includes(v.preferred) ? v.preferred : DEFAULT_ENGINE_ID;
  const disabled = Array.isArray(v.disabled)
    ? [...new Set(v.disabled.filter((id): id is string => typeof id === "string" && SEARCH_ENGINE_IDS.includes(id)))]
    : [];
  return { preferred, disabled };
}

/** Every enabled engine, the preferred one first, then the default order. */
export function chainOrder(config: SearchConfig): SearchEngine[] {
  const ids = [config.preferred ?? DEFAULT_ENGINE_ID, ...SEARCH_ENGINE_IDS.filter((id) => id !== (config.preferred ?? DEFAULT_ENGINE_ID))];
  return ids
    .filter((id) => !config.disabled.includes(id))
    .map((id) => engineById(id))
    .filter((e): e is SearchEngine => e !== undefined);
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

const COMMON = new Set(["the", "and", "for", "with", "how", "what", "who", "why", "when", "where", "are", "was", "is", "to", "in", "on", "of", "a", "an", "do", "does", "can", "you", "best", "from"]);

/** Whether results are about the words that were searched: a third of the telling words appear in them. */
export function answersQuery(query: string, found: string): boolean {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].filter((w) => !COMMON.has(w));
  const text = found.toLowerCase();
  return words.length === 0 || words.filter((w) => text.includes(w.length > 4 ? w.slice(0, -1) : w)).length * 3 >= words.length;
}

export { EngineHealth };
