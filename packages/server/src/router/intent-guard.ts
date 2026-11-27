/**
 * Defect D-1 (docs/engineering/live/cli-connections.md): an agent that only SAYS what it will do ("I'll explore the code...",
 * "plan only, approve and I'll apply it") and makes no tool call and no edit has not done the step. Treated as a success it would
 * end the turn with nothing done. Here it is a FAILED step: the router's own fallback gives the step to the next model.
 *
 * Generic: it looks only at the events of one step (text and tool calls), never at which agent or transport produced them, and only
 * when the request offered tools (a plain chat answer is never judged).
 */
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";

const INTENT = /\b(?:i(?:'|’)ll|i will|i(?:'|’)m going to|i am going to|i shall|let me|let(?:'|’)s|i(?:'|’)d (?:start|begin|first)|i would (?:start|begin|first|need to)|i can (?:now )?(?:start|begin|proceed|go ahead|apply|implement|make)|going to|next,? i|first,? i|plan only|once you (?:approve|confirm))\b/i;
const DONE = /\b(?:done|completed?|finished|created|updated|wrote|written|added|fixed|implemented|applied|removed|renamed|here(?:'|’)s|here is|here are|i(?:'|’)ve|i have|the (?:answer|result) is|all set|tests? pass(?:ed)?)\b/i;
const APPROVAL_ASK = /\b(?:approve|approval)\b/i;
/** A plan held back until the user clicks or says something ("Please review the plan and click Proceed"): nothing was done. */
const PLAN_WAIT = /\bplan (?:is )?(?:now )?ready (?:for (?:your )?review|to review)\b|\breview (?:the|this|my) plan\b|\bapprove (?:the|this|my) plan\b|\bclick [*"“]*proceed\b|\b(?:say|reply with) ["“](?:looks good|proceed|go ahead)["”]/i;
const REFUSAL = /\b(?:plan mode|read-?only mode|can(?:'|’)?t (?:write|edit|modify|create)|cannot (?:write|edit|modify|create)|not able to (?:write|edit|modify))\b/i;

/** Every intent-only failure's detail starts with this (repair.ts recognises it; the router's fallback shows it as the reason). */
export const INTENT_ONLY_PREFIX = "intent-only reply, step not done: ";

const SHORT = 700;
const LONG = 4000;

/** Why a reply with no tool call is only an intention (or a refusal to act), or null when it reads as an answer. */
export function intentOnlyReason(text: string): string | null {
  const t = text.trim();
  if (t === "") return null; // an empty reply is handled (as an error) by the stream itself
  if (REFUSAL.test(t) && t.length <= SHORT) return "it said it could not act (a mode that blocks its own tools) and made no tool call";
  if (t.length <= LONG && (PLAN_WAIT.test(t) || (APPROVAL_ASK.test(t) && INTENT.test(t)))) return "it asked for approval of a plan and made no tool call";
  if (INTENT.test(t) && !DONE.test(t) && t.length <= SHORT) return "it only said what it will do and made no tool call";
  return null;
}

export const isIntentOnly = (text: string): boolean => intentOnlyReason(text) !== null;

/**
 * Passes a step's events through, except that a step whose whole reply is an intention (no tool call) ends in an error instead of
 * "finish". Text is held back until the step is known to be a real answer, so the router can still fall back before anything was said.
 */
export async function* guardIntentOnly(stream: AsyncIterable<ProviderEvent>, req: Pick<HarnessModelRequest, "tools">, said?: { text: string }): AsyncGenerator<ProviderEvent> {
  if ((req.tools ?? []).length === 0) {
    yield* stream;
    return;
  }
  let held: ProviderEvent[] = [];
  let spoken = "";
  let passing = false;
  for await (const e of stream) {
    if (passing) {
      yield e;
      continue;
    }
    if (e.type === "text-delta") {
      spoken += e.text;
      held.push(e);
      continue;
    }
    if (e.type === "tool-call") {
      // A command was given: this is real work, whatever else was said.
      passing = true;
      for (const h of held) yield h;
      held = [];
      yield e;
      continue;
    }
    if (e.type === "finish") {
      const why = e.reason === "stop" ? intentOnlyReason(spoken) : null;
      if (why !== null) {
        if (said !== undefined) said.text = spoken;
        yield { type: "error", error: { kind: "invalid_request", detail: INTENT_ONLY_PREFIX + why + " (\"" + spoken.trim().replace(/\s+/g, " ").slice(0, 120) + "\")" } };
        return;
      }
      for (const h of held) yield h;
      held = [];
      yield e;
      continue;
    }
    if (e.type === "error") {
      // The stream's own error: whatever was held is not an answer.
      yield e;
      return;
    }
    yield e;
  }
  for (const h of held) yield h;
}
