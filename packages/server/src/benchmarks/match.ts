/**
 * Maps a benchmark's model name ("Claude Opus 4.6 (High)") to a harness model id ("claude-opus-4-6").
 * Names must agree token for token after normalisation; a lookalike with a different number or
 * size is a different model and never matches. Below THRESHOLD the answer is "no match".
 */
import type { BenchmarkEntry, BenchmarkSource, MatchResult } from "./types.js";

export const THRESHOLD = 0.85;

/** Words that mark packaging, not a different model. Dropping one costs confidence. */
const NOISE = new Set(["latest", "instruct", "chat", "free", "it", "exp", "experimental", "preview"]);

/**
 * Words that make a bracketed suffix an effort or mode variant of the same model ("(High)", "(Thinking)"). Anything else in brackets,
 * such as a release stamp "(0324)", names a different release and stays part of the model's name.
 */
const VARIANT_WORDS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "thinking", "non", "reasoning", "extended", "adaptive", "no"]);
/** Words and sizes that may sit beside an effort word ("thinking-64k-high-effort") but say nothing by themselves. */
const VARIANT_FILLER = (w: string): boolean => w === "effort" || w === "mode" || w === "budget" || w === "tokens" || /^\d+k$/.test(w);
const trailingBracket = /\s*\(([^)]*)\)\s*$/;
const isVariantSuffix = (name: string): boolean => {
  const m = trailingBracket.exec(name);
  if (m === null) return false;
  const words = m[1]!.toLowerCase().split(/[\s,/_-]+/).filter((w) => w !== "");
  // At least one real effort word, and nothing else but effort words or filler: a bare number is a release stamp.
  return words.some((w) => VARIANT_WORDS.has(w)) && words.every((w) => VARIANT_WORDS.has(w) || VARIANT_FILLER(w));
};

/** Lowercase tokens: provider prefix and `:tag` split off, separators and letter/digit boundaries split. */
export function tokens(raw: string): string[] {
  let s = raw.toLowerCase().replace(/[()]/g, " ");
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(/[:._\-\s]+/g, " ").replace(/([a-z])(\d)/g, "$1 $2").replace(/(\d)([a-z])/g, "$1 $2");
  return s.split(" ").filter((t) => t !== "");
}

const isDate = (t: string): boolean => /^20\d{6}$/.test(t);

interface Tier { confidence: number; how: string; key: (t: string[]) => string }
const TIERS: Tier[] = [
  { confidence: 1, how: "exact name", key: (t) => t.join(" ") },
  { confidence: 0.95, how: "date stamp ignored", key: (t) => t.filter((x) => !isDate(x)).join(" ") },
  { confidence: 0.9, how: "packaging words ignored (" + [...NOISE].join(", ") + ")", key: (t) => t.filter((x) => !isDate(x) && !NOISE.has(x)).join(" ") },
];

const hasVariant = isVariantSuffix;

interface Group { base: BenchmarkEntry | null; variants: BenchmarkEntry[] }

/** Entries grouped by their name without the "(High)"-style suffix. */
function group(entries: BenchmarkEntry[]): Map<string, Group> {
  const out = new Map<string, Group>();
  for (const e of entries) {
    const stem = isVariantSuffix(e.name) ? e.name.replace(trailingBracket, "") : e.name;
    const k = stem.toLowerCase();
    const g = out.get(k) ?? { base: null, variants: [] };
    if (hasVariant(e.name)) g.variants.push(e);
    else g.base = e;
    out.set(k, g);
  }
  return out;
}

export class SourceIndex {
  private readonly byTier: Array<Map<string, Group[]>> = TIERS.map(() => new Map());
  constructor(private readonly source: BenchmarkSource) {
    for (const [stem, g] of group(source.entries)) {
      const t = tokens(stem);
      TIERS.forEach((tier, i) => {
        const k = tier.key(t);
        const list = this.byTier[i]!.get(k) ?? [];
        list.push(g);
        this.byTier[i]!.set(k, list);
      });
    }
  }

  match(modelId: string, threshold = THRESHOLD): MatchResult | null {
    const t = tokens(modelId);
    if (t.length === 0) return null;
    for (let i = 0; i < TIERS.length; i++) {
      const tier = TIERS[i]!;
      const hits = this.byTier[i]!.get(tier.key(t));
      if (hits === undefined) continue;
      // Two different benchmark models collapsing to one key is ambiguous: do not pick one.
      if (hits.length !== 1) return null;
      const g = hits[0]!;
      let confidence = tier.confidence;
      let name: string;
      let rating: number;
      let variants: number;
      let how = tier.how;
      if (g.base !== null) {
        name = g.base.name;
        rating = g.base.rating;
        variants = 1;
      } else {
        // Only effort variants are listed: their mean, a step less sure.
        variants = g.variants.length;
        name = g.variants.map((v) => v.name).join(" | ");
        rating = g.variants.reduce((s, v) => s + v.rating, 0) / variants;
        confidence = Math.round((confidence - 0.1) * 100) / 100;
        how += "; mean of " + variants + " effort variants";
      }
      return confidence >= threshold ? { name, sourceId: this.source.id, confidence, rating, variants, how } : null;
    }
    return null;
  }
}
