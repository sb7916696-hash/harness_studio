/**
 * Corroboration of a routing model's "the request is unclear" label (the counterpart of the refusal guard,
 * openclaw/guard.ts).
 *
 * The routing classifier sometimes calls a perfectly plain instruction "ambiguous" (measured 2026-12-16: "Reply with
 * exactly one word: ready." was labelled ambiguous_request and the router asked the user a question instead of
 * routing). A clarifying question is only asked when the request text itself reads as too vague or contradictory;
 * otherwise the model's unclear label is ignored and the turn routes as usual. One-directional: it only ever turns an
 * "unclear" label into "clear", never the reverse.
 */

/** Requests that are only a vague gesture: "do the thing", "fix it", "make it better", "handle the stuff". */
export function checkRuleAmbiguity(text: string): string | null {
  const norm = text.trim().toLowerCase();
  if (/^(do (the )?thing( with the stuff)?|can you (look at|check) that thing( from yesterday)?|make it better|fix it|do something|handle the stuff)\b/i.test(norm)) {
    return "ambiguous_request";
  }
  if (/(run the migration.*don'?t run the migration|do not delete.*delete)/i.test(norm)) {
    return "conflicting_instructions";
  }
  return null;
}

/** A vague target that is the whole object of the request: "fix it", "update this", "clean up that", "sort it out" (not "fix this bug"). */
const VAGUE_TARGET = /\b(?:fix|change|update|improve|refactor|clean(?:\s+up)?|finish|continue|redo|rework|tweak|adjust|sort(?:\s+out)?|handle)\s+(?:it|this|that|them|these|those|things?|stuff|something|everything)(?=\s*(?:[.?!,;]|$|\b(?:please|now|for me|again|properly|up|so|then|too|asap|quickly)\b))/i;
/** "make it better", "get that working", "make the stats thing better". */
const VAGUE_MAKE = /\b(?:make|get)\s+(?:it|this|that|them|things?|stuff|the\s+[\w-]+\s+thing)\s+(?:better|work|working|nicer|cleaner|faster|good|right|done|fixed)\b/i;
/** The same verb asked for and forbidden in one request: "run the migration ... don't run the migration". */
const SELF_CONTRADICTION = /\b(run|do|delete|remove|drop|reset|revert|change|edit|apply|skip|ignore|push|keep)\b[^\n]{0,80}\b(?:don'?t|do not|never|stop)\s+\1\b/i;

/**
 * Whether the request text itself backs an "unclear" label: it is a vague gesture, a bare reference to something
 * ("it again", "the same"), or it contradicts itself. A long, detailed request says what it wants.
 */
export function looksAmbiguous(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (checkRuleAmbiguity(t) !== null) return true;
  if (SELF_CONTRADICTION.test(t)) return true;
  const words = t.split(/\s+/);
  if (words.length > 40) return false;
  if (VAGUE_MAKE.test(t) || VAGUE_TARGET.test(t)) return true;
  if (words.length <= 5 && /\b(it|this|that|again|same|more)\b/i.test(t)) return true;
  return false;
}
