/**
 * What a chat app is doing while its answer is not finished ("Thinking", "Searching the web", "Reading 3 sources"), read from its
 * window so the harness can show it. The text is the app's own and is only displayed.
 */
import { contentLines, looksBusy, norm } from "./heuristics.js";
import type { UiaNode } from "./driver.js";

const STATUS = /^(?:[•·▸›*-]\s*)?(thinking|thought( for)?|reasoning|researching|research(ed)?\b|searching|searched|browsing|reading|analy[sz]ing|analy[sz]ed|working|planning|generating|writing|running|looking|gathering|checking|reviewing|exploring|calling|using|creating|editing|building|testing|compiling)\b/i;
const MAX_STATUS = 120;

export interface AppActivity {
  /** The app's own latest status line that was not on screen before the prompt, or null. */
  status: string | null;
  /** A stop button or a progress line is showing. */
  busy: boolean;
}

export function readActivity(nodes: UiaNode[], before: string[], prompt: string): AppActivity {
  const old = new Set(before.map(norm));
  const asked = norm(prompt);
  const status = contentLines(nodes)
    .map(norm)
    .filter((l) => l.length <= MAX_STATUS && !old.has(l) && !asked.includes(l) && STATUS.test(l))
    .at(-1) ?? null;
  return { status, busy: looksBusy(nodes) };
}

/** One line for the harness: the app's status, else how much of the answer is there. */
export function describeActivity(activity: AppActivity, replyChars: number, elapsedMs: number): string {
  const time = elapsedMs >= 60_000 ? Math.floor(elapsedMs / 60_000) + " min " + Math.round((elapsedMs % 60_000) / 1000) + " s" : Math.round(elapsedMs / 1000) + " s";
  const what = activity.status ?? (replyChars > 0 ? "writing the answer (" + replyChars + " characters so far)" : activity.busy ? "working" : "waiting for the answer");
  return what + " (" + time + ")";
}
