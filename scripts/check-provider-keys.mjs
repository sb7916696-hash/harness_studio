/**
 * Asks every hosted provider in the list to judge a made-up key, with the same code "Test key" uses.
 * Each must answer "refused": a provider that accepts it, or gives another error, would mislead users.
 * Run after `npm run build`: `npm run check:provider-keys`. No real key is used.
 */
import { createDefaultRegistry, OpenAICompatAdapter, PROVIDER_DIRECTORY, urlPlaceholders } from "../packages/providers/dist/index.js";

const auth = { getSecret: async () => "made-up-key-0123456789abcdef0123456789abcdef" };
const builtIn = createDefaultRegistry().list().filter((a) => a.id !== "ollama");
const known = new Set(builtIn.map((a) => a.id));
const all = [
  ...builtIn.map((adapter) => ({ id: adapter.id, adapter })),
  ...PROVIDER_DIRECTORY.filter((p) => p.local !== true && !known.has(p.id) && urlPlaceholders(p.baseUrl).length === 0)
    .map((p) => ({ id: p.id, adapter: new OpenAICompatAdapter({ profile: { name: p.id, baseUrl: p.baseUrl } }) })),
];
const rows = await Promise.all(all.map(async ({ id, adapter }) => ({ id, ...(await adapter.testConnection(auth)) })));
let wrong = 0;
for (const r of rows.sort((a, b) => a.id.localeCompare(b.id))) {
  const refused = !r.ok && /HTTP 40[013]\b/.test(r.error ?? "");
  if (!refused) wrong++;
  console.log((refused ? "  ok    " : "  LOOK  ") + r.id.padEnd(18) + (r.ok ? "ACCEPTED a made-up key" : r.error) + "  " + r.latencyMs + " ms");
}
console.log("\n" + (rows.length - wrong) + " of " + rows.length + " providers refuse a made-up key.");
process.exit(wrong === 0 ? 0 : 1);
