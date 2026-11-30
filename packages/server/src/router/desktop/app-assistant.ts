/**
 * Getting an app to its message box: apps often stop at their own screens first ("choose a project folder", "start a new chat",
 * "not now"). The harness presses its way through, using the local brain to choose when several buttons would do, and answers a
 * folder dialog with its own project folder. An app that works inside projects is given the harness's own project, so a prompt
 * never lands in one of the user's. Generic: nothing here names an app.
 *
 * Never pressed, whoever suggests it: anything about signing in or out, accounts, paying or upgrading, agreeing or allowing,
 * deleting or removing, sharing, sending, installing or updating, or pointing a saved project at another folder.
 */
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { findInput, norm } from "./heuristics.js";

export const FORBIDDEN_CONTROL = /sign ?(in|up|out)|log ?(in|out)|auth|account|password|subscri|upgrade|\bpro\b|\bplus\b|buy|purchas|\bpay|billing|credit|wallet|accept|agree|consent|\ballow\b|terms|delete|remove|erase|reset|clear|uninstall|install|update|share|publish|\bsend\b|invite|discord|github|google|apple|microsoft|continue with|locate/i;

/** Controls that move towards a chat, best first. */
const WAYS_FORWARD: RegExp[] = [
  /^(choose|select|pick|browse( for)?|open|add) (a |the )?(folder|project|directory|workspace)(\.\.\.|…)?$/i,
  /^(new|add|create|open) (project|workspace)(\.\.\.|…)?$/i,
  /^(new|start( a)? new|start( a)?) (chat|conversation|session|thread)$/i,
  /^(retry|try again|reload|refresh|reconnect|keep trying)$/i,
  /^(not now|maybe later|skip( for now)?|got it|dismiss|close|ok|okay|done|continue|next|get started|start|back to (chat|home)|home)$/i,
];
const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem", "SplitButton"]);
const visible = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];
/** An app that works inside projects says so with a control like this. */
const OPENS_PROJECT = /^open (a |the )?(folder|project|directory|workspace)(\.\.\.|…)?$/i;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const baseName = (folder: string) => folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? folder;

/** How far from the window's top right corner its own close button sits. */
const TITLE_BAR_PX = 48;
const TITLE_BUTTON_PX = 60;
/** The window's own close button: pressing it would put the app away instead of moving it on. */
const closesWindow = (n: UiaNode, window: readonly number[] | undefined): boolean =>
  window !== undefined && /^close$/i.test(norm(n.name)) && n.rect[1] - window[1]! <= TITLE_BAR_PX && window[2]! - n.rect[2] <= TITLE_BUTTON_PX;

/** The safe controls that could move the app forward, best first. `window` is the window's rectangle. */
export function forwardControls(nodes: UiaNode[], window?: readonly number[]): UiaNode[] {
  const rank = (n: UiaNode) => WAYS_FORWARD.findIndex((r) => r.test(norm(n.name)));
  return nodes.filter((n) => CLICKABLE.has(n.type) && n.enabled && visible(n) && !FORBIDDEN_CONTROL.test(n.name) && !closesWindow(n, window) && rank(n) >= 0).sort((a, b) => rank(a) - rank(b));
}

export interface AssistOptions {
  /** The folder to give an app that asks for one. */
  folder: () => string;
  /** The brain's choice among safe controls: an index into `options`, or null to take the first. */
  choose?: (goal: string, options: string[]) => Promise<number | null>;
  /** The driver that sees native windows (a folder dialog); default the same driver. */
  native?: DesktopDriver;
  maxSteps?: number;
  settleMs?: number;
  /** How long a still-loading window (nothing to press yet) is waited for. */
  loadMs?: number;
  signal?: AbortSignal;
  onStep?: (line: string) => void;
}

/** Answers a folder dialog of the app's own process with the harness's folder; false when there is none. */
async function answerFolderDialog(native: DesktopDriver, win: DesktopWindow, opts: AssistOptions): Promise<boolean> {
  if (native.chooseFolder === undefined) return false;
  const folder = opts.folder();
  const done = await native.chooseFolder(win, folder).catch(() => ({ chosen: false }));
  if (done.chosen) opts.onStep?.("chose the project folder " + folder);
  return done.chosen;
}

/** Presses through the app's own screens until a message box shows; false when no safe way forward is left. */
export async function unblockApp(driver: DesktopDriver, win: DesktopWindow, opts: AssistOptions): Promise<boolean> {
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 1500));
  const pressed = new Set<string>();
  const loadUntil = Date.now() + (opts.loadMs ?? 60_000);
  for (let step = 0; step < (opts.maxSteps ?? 6); ) {
    if (opts.signal?.aborted === true) return false;
    if (await answerFolderDialog(opts.native ?? driver, win, opts)) {
      step++;
      await pause();
      continue;
    }
    const snap = await driver.snapshot(win);
    // The harness's own project first: its "new chat in <folder>", else "open project" and the folder box that follows.
    const own = new RegExp("^new (chat|conversation|session|thread) in " + escaped(baseName(opts.folder())) + "$", "i");
    const mine = snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && own.test(norm(n.name)));
    const opener = mine ?? snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && visible(n) && OPENS_PROJECT.test(norm(n.name)));
    if (opener !== undefined && !pressed.has(norm(opener.name))) {
      pressed.add(norm(opener.name));
      opts.onStep?.('pressed "' + norm(opener.name) + '"');
      await driver.invoke(win, snap.seq, opener.id, { background: true });
      step++;
      await pause();
      continue;
    }
    if (findInput(snap.nodes) !== null) return true;
    const options = forwardControls(snap.nodes, snap.rect).filter((n) => !pressed.has(norm(n.name)));
    if (options.length === 0) {
      // Nothing to press and nothing to type into: the app may still be loading.
      if (Date.now() >= loadUntil) return false;
      await pause();
      continue;
    }
    let pick = 0;
    if (options.length > 1 && opts.choose !== undefined) {
      const chosen = await opts.choose("reach the message box of this app to send it a coding task", options.map((n) => norm(n.name))).catch(() => null);
      if (chosen !== null && chosen >= 0 && chosen < options.length) pick = chosen;
    }
    const control = options[pick]!;
    pressed.add(norm(control.name));
    opts.onStep?.('pressed "' + norm(control.name) + '"');
    await driver.invoke(win, snap.seq, control.id, { background: true });
    step++;
    await pause();
  }
  return findInput((await driver.snapshot(win)).nodes) !== null;
}
