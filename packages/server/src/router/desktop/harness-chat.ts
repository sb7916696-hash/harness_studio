/**
 * One chat per app for THE-VEL: it is found again and reused; when the user deleted it, a new one is made. The user's own chats
 * are not typed into whenever the app offers a way to start a new one. Generic: nothing here names an app.
 */
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { contentLines, findInput, norm } from "./heuristics.js";
import type { ControlHint } from "./profiles.js";

export interface ChatMemory {
  /** The first line of every message sent into the chat; apps often title the chat after the first one. */
  marker: string;
  /** Text that is only ever in this chat: any of it on screen means this chat is open. */
  anchors: string[];
  /** The folder an app that works on files was in when the chat was made. */
  folder?: string;
}

/**
 * kept: our chat is open. reopened: chosen again from the app's list. new: a fresh chat (the caller marks it).
 * current: the app offers no way to start one, so the open chat is used.
 */
export type ChatState = "kept" | "reopened" | "new" | "current";

export const NEW_CHAT_CONTROL = /(^|\b)(new|start|create)(\s+a)?\s+(chat|conversation|session|thread|topic)\b|^new$|^\+$|^plus$|^start\b|ask (gemini|chatgpt|claude|copilot)/i;
/** A new-chat control that belongs to one project ("New chat in shop"): the group is the project's name. */
const NEW_CHAT_IN = /new (?:chat|conversation|session|thread) (?:in|for) (.+)$/i;

/** Whether a new-chat control may be pressed: never one that opens a chat inside a project other than the harness's folder. */
function staysHome(name: string, folder: string | undefined): boolean {
  const project = NEW_CHAT_IN.exec(norm(name))?.[1];
  return project === undefined || (folder !== undefined && project.trim().toLowerCase() === folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.toLowerCase());
}
const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem", "TabItem", "TreeItem", "SplitButton"]);
const visible = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];
/** How often a missing new-chat control is looked for again. */
const MORE_LOOKS = 4;
/** Shorter pieces of text turn up in any chat. */
const MIN_ANCHOR = 12;
/** More text than a greeting or a start screen shows. */
const OCCUPIED_LINES = 12;

export const newMarker = (id: string = crypto.randomUUID().slice(0, 6)): string => "UNIVERSAL-HARNESS chat " + id;

/**
 * What is remembered of the chat: its marker only. Every message sent into it starts with the marker, so it stays on screen even in a
 * long chat. Pieces of a prompt or of a reply are not used: the same words ("Here are the files") can be in a chat of the user's.
 */
export function chatMemory(marker: string): ChatMemory {
  return { marker, anchors: [marker] };
}

function isOpen(nodes: UiaNode[], memory: ChatMemory): boolean {
  // Only the chat's own text counts: the same words in the list of chats do not mean it is open.
  const shown = contentLines(nodes.filter((n) => !CLICKABLE.has(n.type))).map(norm);
  // Only the marker counts (an older stored profile may also list pieces of text that other chats can hold).
  return memory.marker.length >= MIN_ANCHOR && shown.some((l) => l.includes(memory.marker));
}

/** Whether the app lists a new chat per project: then a plain "New chat" would open in whichever project is selected. */
export const perProject = (nodes: UiaNode[]): boolean => nodes.some((n) => CLICKABLE.has(n.type) && NEW_CHAT_IN.test(norm(n.name)));

/**
 * The control that starts a new chat. Where the app lists one per project, only the one for the harness's own folder (even when
 * it only shows on hover); else the remembered one, else any new-chat control (in view first, else scrolled away).
 */
export function newChatControl(nodes: UiaNode[], opts: { hint?: ControlHint | undefined; folder?: string | undefined } = {}): UiaNode | undefined {
  const { hint, folder } = opts;
  const find = (pred: (n: UiaNode) => boolean) => nodes.find((n) => visible(n) && n.enabled && pred(n)) ?? nodes.find((n) => n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1] && n.enabled && pred(n));
  const offers = (n: UiaNode) => CLICKABLE.has(n.type) && NEW_CHAT_CONTROL.test(n.name) && !/delete|remove|clear/i.test(n.name) && staysHome(n.name, folder);
  const remembered = (n: UiaNode) => hint !== undefined && n.type === hint.type && (hint.automationId !== "" ? n.automationId === hint.automationId : n.name === hint.name) && staysHome(n.name, folder);
  if (perProject(nodes)) return nodes.find((n) => n.enabled && offers(n) && NEW_CHAT_IN.test(norm(n.name)));
  const wanted = hint !== undefined ? remembered : offers;
  // A folded side bar keeps its controls without any size: they can still be asked to act.
  return find(wanted) ?? nodes.find((n) => n.enabled && wanted(n));
}

export async function ensureHarnessChat(
  driver: DesktopDriver,
  win: DesktopWindow,
  memory: ChatMemory | null,
  opts: { newChatShortcut?: string | null; newChatHint?: ControlHint; settleMs?: number; fresh?: boolean; folder?: string } = {},
): Promise<{ state: ChatState; control?: UiaNode; occupied?: boolean }> {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 1200));
  let snap = await driver.snapshot(win);
  // A control in view first; else one that is only scrolled or slid away (a collapsed side bar), which can still be pressed.
  const find = (pred: (n: UiaNode) => boolean) => snap.nodes.find((n) => visible(n) && n.enabled && pred(n)) ?? snap.nodes.find((n) => n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1] && n.enabled && pred(n));
  if (memory !== null && opts.fresh !== true) {
    if (isOpen(snap.nodes, memory)) return { state: "kept" };
    const entry = find((n) => CLICKABLE.has(n.type) && norm(n.name).includes(memory.marker) && !/delete|remove|rename|share|archive/i.test(n.name));
    if (entry !== undefined) {
      await driver.invoke(win, snap.seq, entry.id, { background: true });
      await settle();
      return { state: "reopened" };
    }
  }
  const hint = opts.newChatHint;
  let control = newChatControl(snap.nodes, { hint, folder: opts.folder });

  // If new chat button is not found, check if a menu or sidebar toggle button is present to expand it
  if (control === undefined) {
    const toggle = find((n) => CLICKABLE.has(n.type) && /(main )?menu|toggle (side|nav)|expand (side|nav)|sidebar/i.test(norm(n.name)));
    if (toggle !== undefined) {
      await driver.invoke(win, snap.seq, toggle.id, { background: true }).catch(() => undefined);
      await settle();
      snap = await driver.snapshot(win);
      control = newChatControl(snap.nodes, { hint, folder: opts.folder });
    }
  }

  // An app that has just started shows its message box before its side bar: the control is looked for a few more times.
  for (let look = 0; control === undefined && look < MORE_LOOKS && (opts.newChatShortcut ?? "") === "" && !perProject(snap.nodes); look++) {
    await settle();
    snap = await driver.snapshot(win);
    if (memory !== null && opts.fresh !== true && isOpen(snap.nodes, memory)) return { state: "kept" };
    control = newChatControl(snap.nodes, { hint, folder: opts.folder });
  }

  if (control !== undefined) {
    await driver.invoke(win, snap.seq, control.id, { background: true });
  } else if (perProject(snap.nodes)) {
    return { state: "current", occupied: true };
  } else if (opts.newChatShortcut != null && opts.newChatShortcut !== "") {
    await driver.press(win, opts.newChatShortcut);
  } else {
    // Try standard fallback shortcuts used by desktop AI apps (ChatGPT, Gemini, Claude, Copilot)
    await driver.press(win, "ctrl+shift+o").catch(() => undefined);
    await settle();
    snap = await driver.snapshot(win);
    const hasInput = findInput(snap.nodes) !== null;
    const lines = contentLines(snap.nodes);
    if (hasInput && lines.length <= OCCUPIED_LINES) {
      return { state: "new" };
    }
    return { state: "current", occupied: lines.length > OCCUPIED_LINES };
  }
  await settle();
  snap = await driver.snapshot(win);
  return { state: "new", ...(control !== undefined ? { control } : {}) };
}
