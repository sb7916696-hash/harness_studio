/**
 * Some apps work in modes chosen next to the message box ("Build", "Plan", "Ask"). The local model picks the one that suits the
 * request. Generic: a group of two to five radio buttons by the box, one of them on, is a mode switch. Anything about accounts,
 * paying, agreeing or removing is never touched. A planning mode, or one that runs on by itself ("Mission", "Autopilot"), is only
 * offered when the request asks for it by name; a tab that only opens a place ("Skills", "History") is never offered.
 */
import { FORBIDDEN_CONTROL } from "./app-assistant.js";
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { findInput, norm } from "./heuristics.js";

/** How far from the message box, in pixels, a mode switch sits. */
const NEAR_PX = 220;

/** The mode switch by the message box, or an empty list. */
export function modeSwitch(nodes: UiaNode[]): UiaNode[] {
  const input = findInput(nodes)?.node;
  if (input === undefined) return [];
  const near = nodes.filter((n) => n.type === "RadioButton" && n.enabled && !n.offscreen && n.rect[1] <= input.rect[3] + NEAR_PX && n.rect[3] >= input.rect[1] - NEAR_PX);
  const names = near.map((n) => norm(n.name));
  const sound = near.length >= 2 && near.length <= 5 && names.every((n) => n.length > 0 && n.length <= 24 && !FORBIDDEN_CONTROL.test(n)) && near.filter((n) => n.selected === true).length === 1;
  return sound ? near : [];
}

/** Modes offered only when the request names them: they answer with a plan, or keep working and spending on their own. */
const ASKED_FOR: Array<[mode: RegExp, request: RegExp]> = [
  [/plan/i, /\bplan\b/i],
  [/mission/i, /\bmission\b/i],
  [/autopilot|autonomous|auto[- ]?run|yolo/i, /\b(autopilot|autonomous)\b/i],
];
/** Entries that sit beside the modes but open a page of the app instead of changing how it answers. */
const PLACES = /skill|setting|history|librar|connector|plugin|extension|template|market|file|tool|memor|account/i;
const wantedFor = (name: string, request: string): boolean => !PLACES.test(name) && ASKED_FOR.every(([mode, asked]) => !mode.test(name) || asked.test(request));

export type Pick = (system: string, question: string, options: string[]) => Promise<number | null>;

/** Switches to the mode the model picks for this request. The mode now on (its name), or null when the app has no mode switch. */
export async function chooseMode(driver: DesktopDriver, win: DesktopWindow, request: string, pick: Pick): Promise<string | null> {
  const snap = await driver.snapshot(win);
  const group = modeSwitch(snap.nodes);
  if (group.length === 0) return null;
  const current = group.find((n) => n.selected === true)!;
  const offered = group.filter((n) => n === current || wantedFor(n.name, request));
  if (offered.length < 2) return norm(current.name);
  const answer = await pick(
    "You set up a coding assistant app. Answer with only the number of the option.",
    "This request will be typed into the app:\n" + request.slice(0, 600) + "\nChoose the mode that does this work directly and answers in the chat:",
    offered.map((n) => norm(n.name)),
  ).catch(() => null);
  const wanted = answer === null ? undefined : offered[answer];
  if (wanted === undefined || wanted === current) return norm(current.name);
  await driver.invoke(win, snap.seq, wanted.id, { background: true });
  return norm(wanted.name);
}
