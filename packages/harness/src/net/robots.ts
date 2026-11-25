/**
 * robots.txt (RFC 9309) for the crawler: parsing, longest-match rule choice, Crawl-delay, and a per-origin cache.
 *
 * Status handling follows the RFC: 2xx is parsed, 4xx means "no rules" (everything allowed), and a 5xx or an
 * unreachable file means "do not crawl" for now. The crawler's product token is `the-vel`.
 */
import { guardedGet, type GuardedOptions } from "./guarded-fetch.js";

export const ROBOTS_TOKEN = "the-vel";

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsRules {
  rules: Rule[];
  crawlDelaySeconds: number | null;
  /** True for "do not crawl at all" (the file could not be read because the server failed). */
  denyAll: boolean;
}

export const ALLOW_ALL: RobotsRules = { rules: [], crawlDelaySeconds: null, denyAll: false };
export const DENY_ALL: RobotsRules = { rules: [], crawlDelaySeconds: null, denyAll: true };

/** The rules that apply to `token`: its own group if there is one, otherwise `*`. */
export function parseRobots(text: string, token = ROBOTS_TOKEN): RobotsRules {
  const groups: Array<{ agents: string[]; rules: Rule[]; delay: number | null }> = [];
  let current: { agents: string[]; rules: Rule[]; delay: number | null } | null = null;
  let collecting = false; // consecutive User-agent lines share one group
  for (const rawLine of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!collecting || current === null) {
        current = { agents: [], rules: [], delay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collecting = true;
      continue;
    }
    collecting = false;
    if (current === null) continue;
    if (field === "allow" || field === "disallow") {
      if (value !== "") current.rules.push({ allow: field === "allow", pattern: value });
      else if (field === "allow") current.rules.push({ allow: true, pattern: "" });
    } else if (field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.delay = n;
    }
  }
  const own = groups.filter((g) => g.agents.some((a) => a !== "" && a !== "*" && token.includes(a)));
  const chosen = own.length > 0 ? own : groups.filter((g) => g.agents.includes("*"));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelaySeconds: chosen.map((g) => g.delay).find((d) => d !== null) ?? null,
    denyAll: false,
  };
}

/** Wildcard match (`*` any run, trailing `$` anchors) by greedy segment search: no regex, so a hostile robots.txt cannot cause catastrophic backtracking. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split("*");
  const first = parts[0]!;
  if (!path.startsWith(first)) return false;
  if (parts.length === 1) return anchored ? path.length === first.length : true;
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    if (part === "") continue;
    const at = path.indexOf(part, pos);
    if (at < 0) return false;
    pos = at + part.length;
  }
  const last = parts[parts.length - 1]!;
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return last === "" || path.indexOf(last, pos) >= 0;
}

/** Longest matching pattern wins; allow wins a tie; no match means allowed. */
export function isAllowed(rules: RobotsRules, pathAndQuery: string): boolean {
  if (rules.denyAll) return false;
  let best: { length: number; allow: boolean } | null = null;
  for (const rule of rules.rules) {
    if (rule.pattern === "" || !matches(rule.pattern, pathAndQuery)) continue;
    const length = rule.pattern.length;
    if (best === null || length > best.length || (length === best.length && rule.allow)) best = { length, allow: rule.allow };
  }
  return best === null ? true : best.allow;
}

/** Fetches and remembers robots.txt per origin. */
export class RobotsCache {
  private readonly cache = new Map<string, { rules: RobotsRules; at: number }>();

  constructor(
    private readonly fetchOptions: GuardedOptions = {},
    private readonly ttlMs = 10 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async rulesFor(origin: string): Promise<RobotsRules> {
    const hit = this.cache.get(origin);
    if (hit !== undefined && this.now() - hit.at < this.ttlMs) return hit.rules;
    let rules: RobotsRules;
    try {
      const res = await guardedGet(origin + "/robots.txt", { ...this.fetchOptions, maxBytes: 512 * 1024, timeoutMs: Math.min(this.fetchOptions.timeoutMs ?? 15_000, 15_000), acceptType: () => true });
      if (res.status >= 200 && res.status < 300) rules = parseRobots(res.body.toString("utf-8"));
      else if (res.status >= 400 && res.status < 500) rules = ALLOW_ALL;
      else rules = DENY_ALL;
    } catch {
      rules = DENY_ALL;
    }
    this.cache.set(origin, { rules, at: this.now() });
    return rules;
  }

  async allowed(url: string): Promise<{ allowed: boolean; crawlDelaySeconds: number | null }> {
    const u = new URL(url);
    const rules = await this.rulesFor(u.origin);
    return { allowed: isAllowed(rules, u.pathname + u.search), crawlDelaySeconds: rules.crawlDelaySeconds };
  }
}
