/**
 * One key, any provider: the first-run brain key.
 *
 * The user pastes a single API key and need not pick a provider. The key's own shape says which
 * providers it could belong to (a `gsk_` key is Groq, an `AIza…` key is Google Gemini), and only
 * those are asked: a key is a secret, so it is never sent to a company it cannot belong to. A key
 * whose shape says nothing needs the provider chosen in the list. The first provider that accepts
 * the key wins; a key no provider accepts changes nothing, so Routing stays locked.
 */
export interface BrainKeyTester {
  testConnection(ctx: { getSecret(keyId: string): Promise<string | null> }): Promise<{ ok: boolean; latencyMs?: number; error?: string }>;
}

/** Key shapes, most specific first. The first match decides; ids are provider ids of this app. */
const SHAPES: ReadonlyArray<{ re: RegExp; ids: string[] }> = [
  { re: /^(AIza|AQ\.)/, ids: ["gemini"] },
  { re: /^gsk_/, ids: ["groq"] },
  { re: /^sk-or-/, ids: ["openrouter"] },
  { re: /^sk-ant-/, ids: ["anthropic"] },
  { re: /^xai-/, ids: ["xai"] },
  { re: /^nvapi-/, ids: ["nvidia"] },
  { re: /^csk-/, ids: ["cerebras"] },
  { re: /^hf_/, ids: ["huggingface"] },
  { re: /^tgp_/, ids: ["together"] },
  { re: /^fw_/, ids: ["fireworks"] },
  { re: /^cpk_/, ids: ["chutes"] },
  { re: /^vck_/, ids: ["vercel-gateway"] },
  { re: /^rqsty-/, ids: ["requesty"] },
  { re: /^flp_/, ids: ["friendli"] },
  { re: /^sk-(proj|svcacct|admin|live)-|^sk-.*T3BlbkFJ/, ids: ["openai"] },
  { re: /^sk-cp-/, ids: ["minimax"] },
  { re: /^[0-9a-f]{32}\.[A-Za-z0-9]{10,}$/, ids: ["zai"] },
  // A bare `sk-` key could be any of these; they are asked in turn.
  { re: /^sk-/, ids: ["openai", "opencode", "deepseek", "moonshot", "minimax", "dashscope", "siliconflow"] },
];

/** The providers this key could belong to, most likely first. A chosen provider is the only one. */
export function keyCandidates(key: string, known: Iterable<string> = [], preferred?: string): string[] {
  const all = new Set(known);
  const ids = preferred !== undefined ? [preferred] : (SHAPES.find((s) => s.re.test(key))?.ids ?? []);
  return ids.filter((id) => all.has(id));
}

export type BrainKeyDetection =
  | { ok: true; provider: string; latencyMs?: number }
  | { ok: false; error: string };

/** Why one provider did not take the key, in plain words. */
function refusal(name: string, error: string): string {
  // Google and xAI answer 400, not 401, to a wrong key.
  const refused = /HTTP 40[013]\b/.exec(error);
  if (refused !== null) return name + " refused the key (" + refused[0] + ")";
  if (/fetch failed|timeout|aborted|ENOTFOUND|ECONN/i.test(error)) return name + " could not be reached (check the internet connection)";
  return name + " answered with an error (" + error + ")";
}

/** Tries the key against each candidate; the first provider that accepts it wins. */
export async function detectBrainKey(
  key: string,
  opts: { known?: Iterable<string>; preferred?: string; adapterFor: (id: string) => BrainKeyTester | null; nameOf?: (id: string) => string },
): Promise<BrainKeyDetection> {
  const why: string[] = [];
  for (const id of keyCandidates(key, opts.known ?? [], opts.preferred)) {
    const adapter = opts.adapterFor(id);
    if (adapter === null) continue;
    let error = "no answer";
    try {
      const result = await adapter.testConnection({ getSecret: async () => key });
      if (result.ok) return { ok: true, provider: id, ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}) };
      if (result.error !== undefined && result.error !== "") error = result.error;
    } catch (e) {
      error = (e as Error).message;
    }
    why.push(refusal(opts.nameOf?.(id) ?? id, error));
  }
  if (why.length === 0) {
    return { ok: false, error: "This key does not show which provider it is from. Choose the provider in the list, then try again." };
  }
  return {
    ok: false,
    error: why.join("; ") + ". Check that the whole key was copied" + (opts.preferred === undefined ? ", or choose its provider in the list." : " and that this is the right provider."),
  };
}
