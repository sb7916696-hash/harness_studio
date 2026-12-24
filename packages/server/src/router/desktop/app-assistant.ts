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

/** Putting a notice away: nothing is installed, bought or agreed to by it, so it may name an update ("Skip this update"). */
const DISMISS = /^((no,? )?(thanks|thank you)|(maybe |remind me |ask me |update |install |do it )?later|remind me (tomorrow|next time)|not now|cancel|close|dismiss|hide|ignore|skip|got it)( (this |the )?(update|version|notice|notification|banner|message|dialog|popup|pop-up|modal|alert|for now))?[.!]?$|^[×✕✖⨯x]$/i;
/** What a notice about a new version says. */
const NOTICE_TEXT = /\b(update|updated|updating|new version|what.?s new|release notes|changelog|restart to|relaunch|now available)\b/i;
/** An icon button without a name, as the corner cross of a notice is. */
const ICON_MAX_PX = 48;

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

/** The strip at the window's top right with its own minimise, maximise and close buttons: never pressed. */
const WINDOW_BUTTONS_PX = 160;
const inWindowButtons = (n: UiaNode, window: readonly number[] | undefined): boolean =>
  window !== undefined && n.rect[1] - window[1]! <= TITLE_BAR_PX && window[2]! - n.rect[2] <= WINDOW_BUTTONS_PX;

/**
 * Buttons that put a notice away, best first: a named one ("Cancel", "Later", "Skip this update"), else the unnamed cross in the
 * corner of a notice about a new version (an icon at the right of the text, level with it or just above).
 */
export function dismissControls(nodes: UiaNode[], window?: readonly number[]): UiaNode[] {
  const usable = nodes.filter((n) => CLICKABLE.has(n.type) && n.enabled && visible(n) && !closesWindow(n, window));
  const named = usable.filter((n) => DISMISS.test(norm(n.name)) && !(inWindowButtons(n, window) && /^(close|[×✕✖⨯x])$/i.test(norm(n.name))));
  const notices = nodes.filter((n) => !CLICKABLE.has(n.type) && visible(n) && n.name.length < 300 && NOTICE_TEXT.test(n.name));
  const crosses = usable.filter((n) => {
    if (norm(n.name) !== "" || inWindowButtons(n, window)) return false;
    const [l, t, r, b] = n.rect;
    if (r - l > ICON_MAX_PX || b - t > ICON_MAX_PX) return false;
    return notices.some((m) => l >= m.rect[0] + (m.rect[2] - m.rect[0]) / 2 && l - m.rect[2] <= 400 && t >= m.rect[1] - 60 && t <= m.rect[1] + 30);
  });
  return [...named, ...crosses];
}

/** The safe controls that could move the app forward, best first. `window` is the window's rectangle. */
export function forwardControls(nodes: UiaNode[], window?: readonly number[]): UiaNode[] {
  const rank = (n: UiaNode) => WAYS_FORWARD.findIndex((r) => r.test(norm(n.name)));
  return nodes.filter((n) => CLICKABLE.has(n.type) && n.enabled && visible(n) && !FORBIDDEN_CONTROL.test(n.name) && !closesWindow(n, window) && rank(n) >= 0).sort((a, b) => rank(a) - rank(b));
}

/** One control of a view, told apart from others with the same (or no) name. */
const keyOf = (n: UiaNode): string => norm(n.name) !== "" ? norm(n.name) : "icon@" + n.rect.join(",");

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
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 700));
  const pressed = new Set<string>();
  const loadUntil = Date.now() + (opts.loadMs ?? 60_000);
  for (let step = 0; step < (opts.maxSteps ?? 6); ) {
    if (opts.signal?.aborted === true) return false;
    // The message box is already there: nothing has to be pressed. Looked at before anything else because
    // answering a folder dialog costs a scan of its own (seconds) and a chat app never shows one.
    const snap = await driver.snapshot(win);
    if (findInput(snap.nodes) !== null) return true;
    if (await answerFolderDialog(opts.native ?? driver, win, opts)) {
      step++;
      await pause();
      continue;
    }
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
    // A notice (an update, a tip) that covers the chat is put away first: that is never the brain's choice to weigh.
    const notice = dismissControls(snap.nodes, snap.rect).find((n) => !pressed.has(keyOf(n)));
    if (notice !== undefined) {
      pressed.add(keyOf(notice));
      opts.onStep?.("closed a notice" + (norm(notice.name) !== "" ? ' ("' + norm(notice.name) + '")' : ""));
      await driver.invoke(win, snap.seq, notice.id, { background: true });
      step++;
      await pause();
      continue;
    }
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
