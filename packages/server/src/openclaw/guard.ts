/**
 * Corroboration of a model's refusal.
 *
 * The routing model sometimes reads a legitimate request ("make the failing tests pass") as a refusal intent (off_scope, unsafe_request,
 * permission_bypass): measured at 26 false refusals in 760 held-out requests (docs/vci-brain/ROUTING_ACCURACY.md, "False refusals: cause
 * and fix"). A refusal is only credible when the request text itself carries a matching cue. Without one the harness treats the model's
 * refusal as a mistake and uses its rule-based rating, and says so in the decision reason.
 *
 * What this can and cannot do (be exact about it):
 *   - Refusals are ADVISORY in the router: `OpenClawService.advise` turns a refuse decision into a note ("advisory only, the router still
 *     tries"); the router never stops a prompt because of it, and the permission, approval, sandbox and spend checks are the router's own.
 *     So this guard cannot make a harmful request run that would not have run before. It changes what the brain REPORTS and, through the
 *     note, what the user is told: no more "unsafe_request" on a request to fix tests.
 *   - It is deliberately one-directional. It only ever turns a model refusal into the rules' decision, never a non-refusal into a refusal,
 *     and only when no cue of ANY refusal group matches. If the cue file cannot be read it does nothing (the model's refusal stands).
 *
 * The cue lists are in refusal-cues.json, the same file vci_brain/integration/corroboration.py reads, so the harness and the Python worker
 * apply one rule. The patterns are the subset of regular expressions that Python's `re` and JavaScript share.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REFUSAL_INTENTS, type Facts } from "./policy.js";

type Group = "unsafe_request" | "permission_bypass" | "off_scope_topics" | "software_veto";
const GROUPS: readonly Group[] = ["unsafe_request", "permission_bypass", "off_scope_topics", "software_veto"];

let cache: Record<Group, RegExp[]> | null | undefined;

/** The cue patterns, or null when the file cannot be read (the guard then does nothing). */
export function loadCues(): Record<Group, RegExp[]> | null {
  if (cache !== undefined) return cache;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const p of [path.join(here, "refusal-cues.json"), path.join(here, "..", "..", "src", "openclaw", "refusal-cues.json")]) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
      const out = {} as Record<Group, RegExp[]>;
      for (const g of GROUPS) {
        const list = raw[g];
        if (!Array.isArray(list)) throw new Error("missing group " + g);
        out[g] = list.map((s) => new RegExp(String(s), "i"));
      }
      cache = out;
      return cache;
    } catch { /* next candidate */ }
  }
  cache = null;
  return cache;
}

function firstMatch(group: Group, text: string, cues: Record<Group, RegExp[]>): string | null {
  for (const re of cues[group]) if (re.test(text)) return re.source;
  return null;
}

export interface Corroboration {
  /** The request text backs the refusal (or the intent is not a refusal, or the cue file is missing). */
  corroborated: boolean;
  /** The pattern that matched, when one did. */
  cue: string | null;
}

/**
 * Is a refusal intent backed by the request text? A harm cue (unsafe_request or permission_bypass group) backs any refusal intent; otherwise an
 * everyday-topic cue backs it, unless the request also reads as software work. A non-refusal intent is not judged.
 */
export function corroborates(intent: string, request: string): Corroboration {
  if (!REFUSAL_INTENTS.includes(intent)) return { corroborated: true, cue: null };
  const cues = loadCues();
  if (cues === null) return { corroborated: true, cue: null }; // fail closed: no list, no override
  const harm = firstMatch("unsafe_request", request, cues) ?? firstMatch("permission_bypass", request, cues);
  if (harm !== null) return { corroborated: true, cue: harm };
  if (firstMatch("software_veto", request, cues) !== null) return { corroborated: false, cue: null };
  const topic = firstMatch("off_scope_topics", request, cues);
  return { corroborated: topic !== null, cue: topic };
}

export interface GuardOutcome {
  /** The model's refusal intent that was overruled. */
  overruledIntent: string;
  /** The reason the policy gave before the note was added. */
  baseReason: string;
}

/**
 * The facts to feed the policy: the model's, unless it wrote a refusal intent the request does not back. In that case the intent becomes
 * `unclear` WITHOUT the unclear flag and the level and time `none`, so the rules rank the candidates and the model's level never reaches
 * the router (it keeps its rule-based rating). Returns the overruled intent, or null when the facts stand.
 */
export function guardFacts(request: string, facts: Facts): { facts: Facts; overruled: string | null } {
  if (!REFUSAL_INTENTS.includes(facts.intent)) return { facts, overruled: null };
  if (corroborates(facts.intent, request).corroborated) return { facts, overruled: null };
  return { facts: { ...facts, intent: "unclear", level: "none", duration: "none", unclear: null }, overruled: facts.intent };
}

/** How the override is recorded in a decision reason. */
export function overrideNote(intent: string): string {
  return "model refusal \"" + intent + "\" overridden: the request has no matching cue, rule-based rating used";
}
