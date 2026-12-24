/**
 * Models the owner does not want used. Owner decision 2026-11-27: no Claude models, wherever they are offered (an agent's own
 * Claude app, a Claude model inside another app, or the provider's API). HARNESS_BLOCKED_MODELS replaces the list (comma separated
 * words); set it empty to block nothing. The user's own list (Settings > Routing > Rules, router setting `blockedModels`) replaces the default.
 */
export const DEFAULT_BLOCKED_WORDS: readonly string[] = ["claude", "anthropic", "opus", "sonnet", "haiku", "fable"];

export function blockedModels(env: NodeJS.ProcessEnv = process.env, chosen: readonly string[] = DEFAULT_BLOCKED_WORDS): RegExp | null {
  const raw = env["HARNESS_BLOCKED_MODELS"];
  const words = (raw === undefined ? chosen : raw.split(",")).map((w) => w.trim().toLowerCase()).filter((w) => w !== "");
  if (words.length === 0) return null;
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Whole words, so a name that merely contains one ("octopus") is not caught.
  return new RegExp("(?<![a-z])(?:" + escaped.join("|") + ")(?![a-z])", "i");
}

/** Whether any of the names (agent id, model id, label) is a blocked model's. */
export function isBlocked(blocked: RegExp | null, ...names: Array<string | null | undefined>): boolean {
  return blocked !== null && names.some((n) => typeof n === "string" && blocked.test(n));
}
