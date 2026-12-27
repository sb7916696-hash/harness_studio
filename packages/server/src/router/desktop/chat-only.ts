/**
 * Apps that hold more than a chat: beside it they show other places (coding sessions, work the user started there). The registry names
 * the switch (`desktop.chatOnly`), and Harness-Studio works in the chat place only. The rule fails closed: when the chat place is not
 * seen to be selected, nothing is typed or pressed. Such an app is also the user's own: it is never closed, restarted or started with a
 * debugging port, and it is left alone while the user is in it.
 */
import { DesktopRunError } from "./calibrate.js";
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { norm } from "./heuristics.js";

export interface ChatOnly {
  /** The names the switch to the normal chat can have. */
  chat: string[];
  /** The names of the other places beside it. */
  others: string[];
}

const SWITCH_TYPES = new Set(["RadioButton", "TabItem"]);
const isOn = (n: UiaNode): boolean => n.selected === true || n.toggled === true;
/**
 * The place a switch stands for, or null. The app adds its state to the name ("Code, awaiting your input", "Chat (2)"), which changes
 * while it works; another word after it ("Code review") is another control.
 */
const placeName = (n: UiaNode, names: string[]): string | null => {
  const text = norm(n.name);
  return names.find((name) => text === name || (text.startsWith(name) && /^\s*[^\p{L}\p{N}\s]/u.test(text.slice(name.length)))) ?? null;
};
/** The switch can be in a side bar that a small window hides. */
const SHOW_BAR = /^(show|open|expand) (the )?side ?bar$/i;
const HIDE_BAR = /^(hide|close|collapse) (the )?side ?bar$/i;
/** What was changed to get to the chat, to be put back afterwards. */
export interface CameFrom { place: string | null; bar: boolean }

/** The other places' names are common words ("Code"): only a switch in the same row as the chat's is one of them. */
const sameRow = (a: UiaNode, b: UiaNode): boolean => a.rect[1] < b.rect[3] && b.rect[1] < a.rect[3];

export interface Place { chat: UiaNode; others: UiaNode[]; inChat: boolean }

/** The switch on this screen, or null when it does not show. */
export function placeOf(nodes: UiaNode[], rule: ChatOnly): Place | null {
  const named = (names: string[]) => nodes.filter((n) => SWITCH_TYPES.has(n.type) && placeName(n, names) !== null);
  for (const chat of named(rule.chat)) {
    const others = named(rule.others).filter((o) => sameRow(o, chat));
    if (others.length > 0) return { chat, others, inChat: isOn(chat) && !others.some(isOn) };
  }
  return null;
}

/** Throws unless the screen shows the chat place selected. */
export function assertInChat(nodes: UiaNode[], rule: ChatOnly, name: string): void {
  if (placeOf(nodes, rule)?.inChat !== true) throw new DesktopRunError("REFUSED", "refused: " + name + " is not showing its normal chat any more; Harness-Studio works nowhere else in it");
}

/**
 * Brings the app to its normal chat. Returns what had to be changed for that (to be put back afterwards). Throws, with nothing typed, when the chat cannot be seen to be selected.
 */
export async function enterChat(driver: DesktopDriver, win: DesktopWindow, rule: ChatOnly, name: string, opts: { signal?: AbortSignal; stepMs?: number; looks?: number } = {}): Promise<CameFrom> {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, opts.stepMs ?? 700));
  const from: CameFrom = { place: null, bar: false };
  let pressed = false;
  for (let i = 0; i < (opts.looks ?? 20); i++) {
    if (opts.signal?.aborted === true) throw new DesktopRunError("STOPPED", "stopped");
    const snap = await driver.snapshot(win);
    const place = placeOf(snap.nodes, rule);
    if (place?.inChat === true) return from;
    if (place === null) {
      // A window that is still loading, or one that builds its tree only when it is asked for it.
      if (i === 1) await driver.wakeAccessibility?.(win).catch(() => undefined);
      const bar = i > 0 && !from.bar ? snap.nodes.find((n) => n.type === "Button" && n.enabled && !n.offscreen && SHOW_BAR.test(norm(n.name))) : undefined;
      if (bar !== undefined && (await driver.invoke(win, snap.seq, bar.id, { background: true }).then(() => true, () => false))) from.bar = true;
    } else if (!pressed) {
      pressed = true;
      const open = place.others.find(isOn);
      from.place = open !== undefined ? placeName(open, rule.others) : null;
      await driver.invoke(win, snap.seq, place.chat.id, { background: true });
    }
    await wait();
  }
  // Given up after switching: the user finds the app as it was, unless they are in it by now.
  if ((pressed || from.bar) && (await driver.foregroundInfo().catch(() => null))?.pid !== win.pid) await leaveChat(driver, win, rule, from);
  throw new DesktopRunError("REFUSED", "refused: " + name + "'s normal chat could not be found or opened (is it signed in, with its side bar and top row showing?); nothing was typed");
}

/** How long the app gets to show the user's place again. */
const BACK_MS = 4000;

/** Puts the app back to the place the user had open. Never fatal. */
export async function leaveChat(driver: DesktopDriver, win: DesktopWindow, rule: ChatOnly, from: CameFrom): Promise<void> {
  try {
    if (from.place === null && !from.bar) return;
    let snap = await driver.snapshot(win);
    const place = placeOf(snap.nodes, rule);
    const back = place !== null && !place.others.some(isOn) ? place.others.find((o) => placeName(o, rule.others) === from.place) : undefined;
    if (back !== undefined) {
      await driver.invoke(win, snap.seq, back.id, { background: true });
      // Until it shows: a prompt that comes right after would still find the chat, and lose it a moment later.
      for (const until = Date.now() + BACK_MS; Date.now() < until; ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
        if (placeOf((await driver.snapshot(win)).nodes, rule)?.others.some(isOn) === true) break;
      }
    }
    if (!from.bar) return;
    snap = await driver.snapshot(win);
    const bar = snap.nodes.find((n) => n.type === "Button" && n.enabled && !n.offscreen && HIDE_BAR.test(norm(n.name)));
    if (bar !== undefined) await driver.invoke(win, snap.seq, bar.id, { background: true });
  } catch { /* the chat stays open */ }
}
