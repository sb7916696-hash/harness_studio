/**
 * Benchmark numbers for a model, found on the web. Only numbers that a search result states
 * next to a benchmark's name, in a result about that model, are taken, each with the page
 * it came from; nothing is guessed. Coding is SWE-bench Verified, reasoning is GPQA Diamond.
 * Speed has no common 0-100 measure, so it is left to the user.
 */
import { duckDuckGoSearch, type SearchResult } from "@harness-studio/harness";

export interface BenchmarkEvidence {
  metric: "coding" | "reasoning";
  value: number;
  text: string;
  url: string;
}

const NUMBER = /(\d{1,2}(?:\.\d{1,2})?)\s?%/.source;

const PATTERNS: Array<{ metric: BenchmarkEvidence["metric"]; query: string; name: string }> = [
  { metric: "coding", query: "SWE-bench Verified", name: /SWE[- ]?bench(?:\s*Verified)?/.source },
  { metric: "reasoning", query: "GPQA Diamond", name: /GPQA(?:\s*Diamond)?/.source },
];

/** "81% on SWE-bench" first, as it can't be mistaken for the next number; then "SWE-bench: 81%". */
function valueFor(text: string, name: string): { value: number; index: number; length: number } | null {
  const before = new RegExp(NUMBER + /\s*(?:on|in|for|at)\s+(?:the\s+)?/.source + name, "i").exec(text);
  const after = new RegExp(name + /(?:\s*score)?\s*(?:of|:|=|-|is|at|reaches|scores)?\s*/.source + NUMBER, "i").exec(text);
  const m = before ?? after;
  if (m === null) return null;
  return { value: Number(m[1]), index: m.index, length: m[0].length };
}

/** The words of a model's name that a result must mention, so another model's score isn't taken. */
function nameTokens(label: string, modelId: string): string[] {
  return [...new Set((label + " " + modelId).toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length >= 3 && !["latest", "preview", "model"].includes(w)))];
}

export function extractBenchmarks(results: SearchResult[], label: string, modelId: string): BenchmarkEvidence[] {
  const tokens = nameTokens(label, modelId);
  const found: BenchmarkEvidence[] = [];
  for (const { metric, name } of PATTERNS) {
    for (const r of results) {
      const text = r.title + ". " + r.snippet;
      const lower = text.toLowerCase();
      if (tokens.filter((t) => lower.includes(t)).length < Math.min(2, tokens.length)) continue;
      const m = valueFor(text, name);
      if (m === null || !Number.isFinite(m.value) || m.value <= 0 || m.value > 100) continue;
      found.push({ metric, value: Math.round(m.value), text: text.slice(Math.max(0, m.index - 80), m.index + m.length + 40), url: r.url });
      break;
    }
  }
  return found;
}

export async function lookupBenchmarks(label: string, modelId: string, signal: AbortSignal): Promise<{ evidence: BenchmarkEvidence[]; error?: string }> {
  const evidence: BenchmarkEvidence[] = [];
  const errors: string[] = [];
  for (const { metric, query } of PATTERNS) {
    const found = await duckDuckGoSearch('"' + label + '" ' + query + " score", 10, signal);
    if ("error" in found) {
      errors.push(found.error);
      continue;
    }
    evidence.push(...extractBenchmarks(found.results, label, modelId).filter((e) => e.metric === metric));
  }
  return { evidence, ...(evidence.length === 0 && errors.length > 0 ? { error: errors[0] } : {}) };
}
