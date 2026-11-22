/** A coarse intent for a prompt, by keyword. No model call; the same text always gives the same intent. */
import crypto from "node:crypto";
import type { Intent } from "./types.js";

const RULES: Array<[Intent, RegExp]> = [
  ["test", /\b(tests?|vitest|jest|pytest|coverage|spec)\b/i],
  ["fix", /\b(fix|bug|error|crash|broken|fails?|failing|debug\w*|stack ?trace|exception)\b/i],
  ["refactor", /\b(refactor\w*|clean ?up|rename|restructure|simplif\w*|migrat\w*)\b/i],
  ["review", /\b(review|audit|critique|check (?:this|my))\b/i],
  ["docs", /\b(docs?|readme|docstring|comment\w*|document\w*|changelog)\b/i],
  ["explain", /\b(explain|what is|what does|how do(?:es)?|why|summari[sz]e|describe)\b/i],
  ["search", /\b(find|search|where is|locate|list all|grep)\b/i],
  ["ops", /\b(deploy|install|docker|ci|pipeline|config\w*|setup|set up|build script)\b/i],
  ["implement", /\b(implement\w*|add|build|create|write|make|generate|support)\b/i],
];

export function classifyIntent(prompt: string): Intent {
  for (const [intent, re] of RULES) if (re.test(prompt)) return intent;
  return "other";
}

export function hashPrompt(prompt: string): string {
  return crypto.createHash("sha256").update(prompt.trim().toLowerCase()).digest("hex").slice(0, 16);
}
