/**
 * The name every new session, chat or CLI run gets: its PURPOSE, in at most 60 characters, like `Fix: login bug in auth.ts`.
 *
 * Deterministic and offline (no model call): the same input always gives the same title. It is built from the task's intent (the routing
 * brain's facts when it gave them, else the keyword classifier of outcomes/intent.ts) and the key phrase of the request (the first
 * meaningful clause, with the file it names). Safe by construction: secrets are redacted with the shared rules of browser/selection-payload.ts,
 * anything that still looks like a key or token is dropped, only the first clause is used (never file contents or code), and sentences that
 * try to instruct the model ("ignore previous instructions...") are not part of a title.
 */
import { redactText } from "../browser/selection-payload.js";
import { classifyIntent } from "../outcomes/intent.js";

export const TITLE_MAX = 60;

/** What the routing brain knows about the prompt, when it was asked (openclaw Facts, plus an optional subject). */
export interface PurposeFacts {
  intent?: string | null;
  subject?: string | null;
}

/** Intent word (ours and the brain's) to the label a title starts with. One table; an unknown brain intent falls back to the classifier. */
const LABEL: Record<string, string> = {
  fix: "Fix", bugfix: "Fix", debug: "Fix", implement: "Build", feature: "Build", build: "Build", create: "Build", refactor: "Refactor",
  test: "Tests", tests: "Tests", explain: "Explain", question: "Explain", docs: "Docs", document: "Docs", review: "Review", audit: "Review",
  search: "Find", find: "Find", ops: "Setup", setup: "Setup", deploy: "Setup", other: "Task", task: "Task", chat: "Chat",
};

const INJECTION = /\b(?:ignore|disregard|forget|override)\b[^.!?\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your)\b[^.!?\n]{0,30}\b(?:instructions?|rules?|prompts?|messages?)\b|\b(?:system prompt|developer message|jailbreak|you are now|act as (?:an? )?(?:unrestricted|dan)|reveal (?:your|the) (?:prompt|instructions|secrets?|keys?))\b|<\/?(?:system|assistant|tool_call|instructions?)\b/i;
const FILE = /(?:[\w.-]+[\\/])*[\w-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|c|h|json|ya?ml|toml|md|html|css|scss|sql|sh|ps1|vue|svelte|swift)\b/i;
const LEAD = /^(?:(?:hey|hi|hello|please|pls|kindly|ok(?:ay)?|so|now|and|then)[\s,]+)*(?:(?:can|could|would|will) you(?: please)?|i (?:need|want|would like|'d like) (?:you )?to|i need|i want|let'?s|help me(?: to)?|go ahead and|you should|you must)?\s*/i;
const VERB = /^(?:fix(?:ing)?|debug|resolve|implement|add|build|create|make|write|generate|refactor|rename|clean ?up|simplify|migrate|review|audit|check|explain|describe|summari[sz]e|find|search|locate|list|install|set ?up|configure|deploy|update|change|remove|delete|test|document)\b[\s:,-]*/i;

/** A word that looks like a credential: long, mixed letters and digits, or hex, or a known prefix. Dropped from titles. */
function secretish(word: string): boolean {
  const w = word.replace(/^[^\w[]+|[^\w\]]+$/g, "");
  if (w === "[redacted]") return true;
  if (w.length >= 20 && /\d/.test(w) && /[a-z]/i.test(w) && !/[\\/.]/.test(w)) return true;
  if (/^[A-Fa-f0-9]{16,}$/.test(w)) return true;
  return /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|npm|xox[baprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9]{6,}/.test(w);
}

function firstClause(text: string): string {
  // Only prose: code fences and anything after the first blank line (pasted material) are not the purpose.
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ").split(/\n\s*\n/)[0] ?? "";
  const sentences = prose.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s !== "");
  const kept = sentences.find((s) => !INJECTION.test(s) && /[\p{L}\p{N}]/u.test(s));
  return kept ?? "";
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, Math.max(0, max - 1));
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,;:-]+$/, "") + "…";
}

export function purposeTitle(prompt: string, facts?: PurposeFacts): string {
  const raw = typeof prompt === "string" ? prompt.slice(0, 4000) : "";
  const clean = redactText(raw).replace(/\s+/g, (m) => (m.includes("\n") ? "\n" : " "));
  const clause = firstClause(clean);
  const factIntent = facts?.intent?.trim().toLowerCase() ?? "";
  const intent = LABEL[factIntent] !== undefined ? factIntent : classifyIntent(clause === "" ? "" : clause);
  const label = LABEL[intent] ?? "Task";
  const file = FILE.exec(clause)?.[0] ?? FILE.exec(clean)?.[0] ?? null;
  let phrase = (facts?.subject?.trim() ?? "") !== "" ? redactText(facts!.subject!.trim()) : clause;
  phrase = phrase.replace(LEAD, "").replace(VERB, "").replace(/^(?:the|a|an|my|our|this|that)\s+/i, "").replace(/[\s.!?:;,]+$/, "");
  phrase = phrase.split(/\s+/).filter((w) => !secretish(w)).join(" ").replace(/\[redacted\]/g, "").trim();
  if (phrase === "" && file === null) return label === "Task" ? "New task" : label + " task";
  if (file !== null && !phrase.toLowerCase().includes(file.toLowerCase())) phrase = phrase === "" ? file : phrase + " in " + file;
  const head = label + ": ";
  return head + clip(phrase, TITLE_MAX - head.length);
}

/** Whether a session title is still the placeholder (never overwrite a name the user chose). */
export const isPlaceholderTitle = (title: string | null | undefined): boolean => title === null || title === undefined || title === "" || title === "New session";
