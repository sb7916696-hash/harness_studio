/**
 * One chat per app for THE-VEL: it is found again and reused; when the user deleted it, a new one is made. The user's own chats
 * are not typed into whenever the app offers a way to start a new one. Generic: nothing here names an app.
 */
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { contentLines, norm } from "./heuristics.js";
import type { ControlHint } from "./profiles.js";

export interface ChatMemory {
  /** The first line of every message sent into the chat; apps often title the chat after the first one. */
  marker: string;
  /** Text that is only ever in this chat: any of it on screen means this chat is open. */
  anchors: string[];
}

/**
 * kept: our chat is open. reopened: chosen again from the app's list. new: a fresh chat (the caller marks it).
 * current: the app offers no way to start one, so the open chat is used.
 */
export type ChatState = "kept" | "reopened" | "new" | "current";

export const NEW_CHAT_CONTROL = /new (chat|conversation|session|thread)|^new$|start (a )?new (chat|conversation)/i;
const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem", "TabItem", "TreeItem", "SplitButton"]);
const visible = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];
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

export async function ensureHarnessChat(
  driver: DesktopDriver,
  win: DesktopWindow,
  memory: ChatMemory | null,
  opts: { newChatShortcut?: string | null; newChatHint?: ControlHint; settleMs?: number; fresh?: boolean } = {},
): Promise<{ state: ChatState; control?: UiaNode; occupied?: boolean }> {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 1200));
  let snap = await driver.snapshot(win);
  // A control in view first; else one that is only scrolled or slid away (a collapsed side bar), which can still be pressed.
  const find = (pred: (n: UiaNode) => boolean) => snap.nodes.find((n) => visible(n) && n.enabled && pred(n)) ?? snap.nodes.find((n) => n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1] && n.enabled && pred(n));
  if (memory !== null && opts.fresh !== true) {
    if (isOpen(snap.nodes, memory)) return { state: "kept" };
    const entry = find((n) => CLICKABLE.has(n.type) && norm(n.name).includes(memory.marker) && !/delete|remove|rename|share|archive/i.test(n.name));
    if (entry !== undefined) {
      await driver.invoke(win, snap.seq, entry.id);
      await settle();
      return { state: "reopened" };
    }
  }
  const hint = opts.newChatHint;
  const control = find((n) => (hint !== undefined ? n.type === hint.type && (hint.automationId !== "" ? n.automationId === hint.automationId : n.name === hint.name) : CLICKABLE.has(n.type) && NEW_CHAT_CONTROL.test(n.name) && !/delete|remove|clear/i.test(n.name)));
  if (control !== undefined) await driver.invoke(win, snap.seq, control.id);
  else if (opts.newChatShortcut != null && opts.newChatShortcut !== "") await driver.press(win, opts.newChatShortcut);
  // "occupied": the open chat already holds a conversation, which can only be the user's.
  else return { state: "current", occupied: contentLines(snap.nodes).length > OCCUPIED_LINES };
  await settle();
  snap = await driver.snapshot(win);
  return { state: "new", ...(control !== undefined ? { control } : {}) };
}
