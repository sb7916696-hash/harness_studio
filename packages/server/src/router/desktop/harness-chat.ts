/**
 * One chat per app for THE-VEL: it is found again and reused; when the user deleted it, a new one is made. The user's own chats
 * are not typed into whenever the app offers a way to start a new one. Generic: nothing here names an app.
 */
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { contentLines, norm } from "./heuristics.js";
import type { ControlHint } from "./profiles.js";

export interface ChatMemory {
  /** The first line of the first message of the chat; apps often title the chat after it. */
  marker: string;
  /** Pieces of text sent and received in it: any of them on screen means this chat is open. */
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

export const newMarker = (id: string = crypto.randomUUID().slice(0, 6)): string => "UNIVERSAL-HARNESS chat " + id;

/** The pieces remembered after an exchange: the marker, the end of what was asked and the start of what came back. */
export function chatMemory(marker: string, sent: string, reply: string): ChatMemory {
  const lines = (text: string) => text.split(/\r?\n/).map(norm).filter((l) => l.length >= MIN_ANCHOR);
  const asked = lines(sent).at(-1);
  const answered = lines(reply)[0];
  return { marker, anchors: [...new Set([marker, asked, answered].flatMap((a) => (a === undefined ? [] : [a.slice(0, 60)])))] };
}

function isOpen(nodes: UiaNode[], memory: ChatMemory): boolean {
  // Only the chat's own text counts: the same words in the list of chats do not mean it is open.
  const shown = contentLines(nodes.filter((n) => !CLICKABLE.has(n.type))).map(norm);
  return memory.anchors.some((a) => a.length >= MIN_ANCHOR && shown.some((l) => l.includes(a)));
}

export async function ensureHarnessChat(
  driver: DesktopDriver,
  win: DesktopWindow,
  memory: ChatMemory | null,
  opts: { newChatShortcut?: string | null; newChatHint?: ControlHint; settleMs?: number; fresh?: boolean } = {},
): Promise<{ state: ChatState; control?: UiaNode }> {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 1200));
  let snap = await driver.snapshot(win);
  if (memory !== null && opts.fresh !== true) {
    if (isOpen(snap.nodes, memory)) return { state: "kept" };
    const entry = snap.nodes.find((n) => visible(n) && n.enabled && CLICKABLE.has(n.type) && norm(n.name).includes(memory.marker) && !/delete|remove|rename|share|archive/i.test(n.name));
    if (entry !== undefined) {
      await driver.invoke(win, snap.seq, entry.id);
      await settle();
      return { state: "reopened" };
    }
  }
  const hint = opts.newChatHint;
  const control = snap.nodes.find((n) => visible(n) && n.enabled && (hint !== undefined ? n.type === hint.type && (hint.automationId !== "" ? n.automationId === hint.automationId : n.name === hint.name) : CLICKABLE.has(n.type) && NEW_CHAT_CONTROL.test(n.name) && !/delete|remove|clear/i.test(n.name)));
  if (control !== undefined) await driver.invoke(win, snap.seq, control.id);
  else if (opts.newChatShortcut != null && opts.newChatShortcut !== "") await driver.press(win, opts.newChatShortcut);
  else return { state: "current" };
  await settle();
  snap = await driver.snapshot(win);
  return { state: "new", ...(control !== undefined ? { control } : {}) };
}
