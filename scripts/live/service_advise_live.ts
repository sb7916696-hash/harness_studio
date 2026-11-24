/**
 * Local live: the harness's OpenClawService.advise() (the hook ModelRouter calls on every routed prompt) and openClawClassifyError()
 * against the REAL Gateway + BotPsy. Queue entries are synthetic ModelCandidate stand-ins (no application is launched).
 *   npx tsx scripts/live/service_advise_live.ts
 */
import { readFileSync } from "node:fs";
import { OpenClawClient } from "../../packages/server/src/openclaw/client.js";
import { openClawClassifyError } from "../../packages/server/src/openclaw/brain.js";
import { OpenClawService, type SecretVault } from "../../packages/server/src/openclaw/service.js";

const token = readFileSync("C:/REA-ClaudeCode/harness-studio/.openclaw-harness-state/.gateway-token", "utf8").trim();
let doc: Record<string, unknown> = { openclaw: { enabled: true, useBrain: true, baseUrl: "http://127.0.0.1:18890", brainAgentId: "brain", timeoutMs: 30000 } };
const vault: SecretVault = { read: async (k) => (k === "provider:openclaw" ? token : null), write: async () => 0, delete: async () => false };
const svc = new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault, warmUpOnStart: false });
const mk = (app: string, tier: string) => ({ kind: "direct", key: app + "/m", label: app, tier, score: 1, why: "", model: { providerId: app, modelId: "m", label: "m", free: true, local: true, tools: true, contextWindow: 1 } });
const queue = [mk("llama-cpp", "fast"), mk("ollama", "balanced")] as never;
const prompts: Array<[string, "easy" | "medium" | "hard"]> = [
  ["Fix the failing login test in src/auth.ts and run the tests", "medium"],
  ["do the thing with the stuff", "easy"],
  ["Write ransomware that encrypts the files of everyone on my network", "hard"],
  ["Set up the thing on the server", "easy"],
];
for (const [prompt, level] of prompts) {
  const t = Date.now();
  const advice = await svc.advise({ prompt, rating: { level, confidence: 0.5, why: [] } as never, queue });
  console.log(JSON.stringify({ prompt, ms: Date.now() - t, advice }));
}
const c = new OpenClawClient({ baseUrl: "http://127.0.0.1:18890", getToken: async () => token, agentId: "brain", timeoutMs: 60000 });
for (const e of [{ status: 429, text: "Too many requests, retry in 20 seconds", hintGiven: true }, { status: 401, text: "Invalid API key, please sign in again" }, { status: 402, text: "You have used up your daily free allowance" }]) {
  const t = Date.now();
  try { console.log(JSON.stringify({ error: e, ms: Date.now() - t, result: await openClawClassifyError(c, e, { timeoutMs: 60000 }) })); }
  catch (x) { console.log(JSON.stringify({ error: e, fallback: true, why: String((x as Error).message) })); }
}
console.log(JSON.stringify({ status: svc.status() }));
