/**
 * Which effort (thinking / reasoning setting) an app should run a task at, chosen only from the levels the app itself lists.
 * Words are placed by `effortRank` (control.ts); a word the table does not know is never used, and an app that lists none gets none.
 *
 *   easy    the lowest sensible one: minimal, low or medium (the lowest of those the app lists)
 *   medium  medium, else high
 *   hard    the highest of high / xhigh / max the app lists
 * When the app lists none of the words a task wants, the nearest listed word by rank is used (never above or below what exists).
 */
import { effortRank, EFFORT_ORDER } from "./control.js";
import type { Difficulty } from "./rate.js";

const rankOf = (w: string): number => effortRank(w) as number;
const WANT: Record<Difficulty, string[]> = { easy: ["minimal", "low", "medium"], medium: ["medium", "high"], hard: ["max", "xhigh", "high"] };

export function chooseEffort(task: Difficulty, available: readonly string[] | null | undefined): string | null {
  // Known words only, each once, in the app's own spelling.
  const known = [...new Map((available ?? []).filter((w) => effortRank(w) !== null).map((w) => [rankOf(w), w] as const)).entries()].sort((a, b) => a[0] - b[0]);
  if (known.length === 0) return null;
  const want = WANT[task].map((w) => rankOf(w));
  // easy: lowest listed among the wanted; medium: first wanted in order; hard: highest listed among the wanted.
  const listed = want.filter((r) => known.some(([k]) => k === r));
  if (listed.length > 0) {
    const pick = task === "easy" ? Math.min(...listed) : task === "hard" ? Math.max(...listed) : listed[0]!;
    return known.find(([k]) => k === pick)![1];
  }
  // Nothing wanted is listed: the nearest listed word to the middle of what the task wants.
  const target = task === "easy" ? Math.min(...want) : task === "hard" ? Math.max(...want) : rankOf("medium");
  return known.reduce((best, cur) => (Math.abs(cur[0] - target) < Math.abs(best[0] - target) ? cur : best))[1];
}

export { EFFORT_ORDER };
