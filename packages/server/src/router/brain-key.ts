/**
 * One key, any provider: the first-run brain key.
 *
 * The user pastes a single API key and does not pick a provider. The key's own prefix says which
 * providers it could belong to (a `gsk_` key is Groq, an `AIza…` key is Google Gemini), and every
 * plausible provider on this machine is tried in turn. The first one that answers with the key wins:
 * that is the provider the key is stored under and the one the router's brain uses. A key no provider
 * accepts changes nothing, so Routing stays locked.
 */
export interface BrainKeyTester {
  testConnection(ctx: { getSecret(keyId: string): Promise<string | null> }): Promise<{ ok: boolean; latencyMs?: number; error?: string }>;
}

/** Prefix patterns, most specific first. A key can match one group only. */
const PREFIXES: ReadonlyArray<{ re: RegExp; ids: string[] }> = [
  { re: /^AIza/, ids: ["gemini", "google"] },
  { re: /^gsk_/, ids: ["groq"] },
  { re: /^sk-or-/, ids: ["openrouter"] },
  { re: /^sk-ant-/, ids: ["anthropic"] },
  { re: /^xai-/, ids: ["xai"] },
  { re: /^nvapi-/, ids: ["nvidia"] },
  { re: /^csk-/, ids: ["cerebras"] },
  { re: /^sk-proj-|^sk-svcacct-|^sk-live-/, ids: ["openai"] },
  { re: /^sk-cp-/, ids: ["minimax"] },
  // A bare `sk-` key could be OpenAI, DeepSeek, Moonshot, MiniMax or OpenRouter; try them in turn.
  { re: /^sk-/, ids: ["openai", "deepseek", "moonshot", "minimax", "openrouter"] },
];

/** No preference: the fast, widely used routers first. */
const ORDER: readonly string[] = [
  "gemini",
  "groq",
  "openrouter",
  "opencode",
  "openai",
  "anthropic",
  "deepseek",
  "xai",
  "moonshot",
  "cerebras",
  "nvidia",
  "zai",
  "google",
];

/** A local model gateway has no key to test; it is never a brain. */
const NO_KEY = new Set(["ollama", "lmstudio", "llama.cpp", "local"]);

/**
 * Every provider this key could belong to, most likely first: an explicit preference, then the
 * prefix's group, then the default order, then anything else this machine knows.
 */
export function keyCandidates(key: string, known: Iterable<string> = [], preferred?: string): string[] {
  const all = new Set(known);
  const fromPrefix = PREFIXES.find((p) => p.re.test(key))?.ids ?? [];
  const ordered = [...(preferred !== undefined ? [preferred] : []), ...fromPrefix, ...ORDER, ...all];
  return [...new Set(ordered)].filter((id) => !NO_KEY.has(id) && all.has(id));
}

export type BrainKeyDetection =
  | { ok: true; provider: string; latencyMs?: number }
  | { ok: false; error: string };

/** Tries the key against each candidate; the first provider that answers wins. */
export async function detectBrainKey(
  key: string,
  opts: { known?: Iterable<string>; preferred?: string; adapterFor: (id: string) => BrainKeyTester | null },
): Promise<BrainKeyDetection> {
  let lastError = "no provider on this machine recognised the key";
  for (const id of keyCandidates(key, opts.known ?? [], opts.preferred)) {
    const adapter = opts.adapterFor(id);
    if (adapter === null) continue;
    try {
      const result = await adapter.testConnection({ getSecret: async () => key });
      if (result.ok) {
        return { ok: true, provider: id, ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}) };
      }
      if (result.error !== undefined && result.error !== "") lastError = result.error;
    } catch (e) {
      lastError = (e as Error).message;
    }
  }
  return { ok: false, error: lastError };
}
