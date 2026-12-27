/**
 * One chat per app for Harness-Studio: it is found again and reused; when the user deleted it, a new one is made. The user's own chats
 * are not typed into whenever the app offers a way to start a new one. Generic: nothing here names an app.
 */
import type { DesktopDriver, DesktopWindow, UiaNode } from "./driver.js";
import { contentLines, contentNodes, findInput, findTextOnScreen, norm } from "./heuristics.js";
import type { ControlHint } from "./profiles.js";

export interface ChatMemory {
  /** The first line of every message sent into the chat; apps often title the chat after the first one. */
  marker: string;
  /** Text that is only ever in this chat: any of it on screen means this chat is open. */
  anchors: string[];
  /** The folder an app that works on files was in when the chat was made. */
  folder?: string;
  /** The tab or list entry that was selected while this chat was open: its fixed id, where the app gives its entries one. */
  entry?: { type: string; automationId: string };
  /** What the app called the chat (a tab, a list entry or the page's title can be its own summary of it). */
  titles?: string[];
}

/** A title every new chat has says nothing about which chat it is. */
const NO_TITLE = /^(untitled|new|session|chat|conversation|thread|home)\b(?: (?:session|chat|conversation|thread))?$/i;
const MAX_TITLES = 4;
const TITLED = new Set(["TabItem", "ListItem", "TreeItem", "Hyperlink", "Button"]);

/** How the open chat can be found again: the entry that is selected, and the title shown for it. */
export function entryOf(nodes: UiaNode[], earlier?: ChatMemory | null): Pick<ChatMemory, "entry" | "titles"> {
  // Ids that several entries share are no ids; "Chat | Code" switches and side panels are no lists of chats.
  const once = (id: string) => id !== "" && nodes.filter((n) => n.automationId === id).length === 1;
  const input = findInput(nodes)?.node;
  const chosen = nodes.filter((n) => (n.type === "TabItem" || n.type === "ListItem" || n.type === "TreeItem") && n.selected === true && n.id !== input?.id);
  const withId = chosen.filter((n) => once(n.automationId));
  const entry = withId.length === 1 ? { type: withId[0]!.type, automationId: withId[0]!.automationId } : undefined;
  const pages = nodes.filter((n) => n.type === "Document").flatMap((n) => norm(n.name).split(/ [-|\u2013\u2014] /)).filter((t) => nodes.some((n) => TITLED.has(n.type) && norm(n.name) === t));
  const titles = [...new Set([...(chosen.length === 1 ? [norm(chosen[0]!.name)] : []), ...pages, ...(earlier?.titles ?? [])])].filter((t) => t.length >= 4 && !NO_TITLE.test(t)).slice(0, MAX_TITLES);
  return { ...(entry !== undefined ? { entry } : earlier?.entry !== undefined ? { entry: earlier.entry } : {}), ...(titles.length > 0 ? { titles } : {}) };
}

/** The page calls itself a new chat ("New session - Claude"): its start page can hold any amount of other text (recent chats, tips). */
const NEW_PAGE = /^new (?:chat|conversation|session|thread|task)$/i;
const titledNew = (nodes: UiaNode[]): boolean => nodes.some((n) => n.type === "Document" && NEW_PAGE.test(norm(n.name).split(/ [-|\u2013\u2014] /)[0]!));

/** An empty chat is on screen: a message box, and at most a greeting. A window that shows no text at all is no proof of that. */
export function emptyChat(nodes: UiaNode[]): boolean {
  const box = findInput(nodes)?.node;
  return box !== undefined && norm(box.value ?? "") === "" && contentLines(nodes).length > 0 && !conversation(nodes);
}

/**
 * kept: our chat is open. reopened: chosen again from the app's list. new: a fresh chat (the caller marks it).
 * current: the app offers no way to start one, so the open chat is used.
 * lost: nothing could be opened and no message box is present, so the caller should run its recovery.
 */
export type ChatState = "kept" | "reopened" | "new" | "current" | "lost";

export const NEW_CHAT_CONTROL = /(^|\b)(new|start|create)(\s+a)?\s+(chat|conversation|session|thread|topic)\b|^(new|start( a)?( new)?) task$|^new$|^\+$|^plus$|^start\b|ask (gemini|chatgpt|claude|copilot)/i;
/** What such a control says when it leaves the project's name out. */
const UNNAMED_PROJECT = /^(?:this |the |a )?(?:project|folder|workspace)$/i;
/** A new-chat control that belongs to one project ("New chat in shop"): the group is the project's name. */
const NEW_CHAT_IN = /new (?:chat|conversation|session|thread) (?:in|for) (.+)$/i;

/** One that opens a chat outside every project ("New chat without a project"): it never touches the user's projects. */
const NEW_CHAT_OUTSIDE = /new (?:chat|conversation|session|thread) (?:without|outside|with no)\b.*(project|folder|workspace)/i;

/** Whether a new-chat control may be pressed: never one that opens a chat inside a project other than the harness's folder. */
function staysHome(name: string, folder: string | undefined): boolean {
  const project = NEW_CHAT_IN.exec(norm(name))?.[1];
  return project === undefined || (folder !== undefined && project.trim().toLowerCase() === folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.toLowerCase());
}
const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem", "TabItem", "TreeItem", "SplitButton"]);
const visible = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];
/** How often a missing new-chat control is looked for again. */
const MORE_LOOKS = 4;
/**
 * New-chat wording as OCR might split it. OCR reads plain words, so this is deliberately plain text
 * (no anchors on the whole string): "New chat", "New conversation", "Start a new chat", "New".
 */
const OCR_NEW_CHAT = /^(new|start|create)$|^(new|start|create) (a )?(chat|conversation|thread|session)$|^(get started)$/i;
/** Shorter pieces of text turn up in any chat. */
const MIN_ANCHOR = 12;
/** More text than a greeting or a start screen shows. */
const OCCUPIED_LINES = 12;
/** Fewer lines than this is a greeting or a start screen, not someone's conversation. */
const GREETING_LINES = 2;
/** The wording every AI app greets with on an empty start screen. */
const GREETING = /^(how can i help|what can i help|how may i help|ask (me )?anything|what would you like|welcome|hi[!,.]? |hello[!,.]? |good (morning|afternoon|evening)|ready when you are)/i;

/**
 * Whether the text on screen is someone's conversation, as opposed to a welcome heading or a start
 * screen. A fixed line count cannot tell them apart — a start screen can have several suggestions —
 * so a greeting is recognised by its wording, and anything else is taken to be a real conversation.
 */
function conversation(nodes: UiaNode[]): boolean {
  const lines = contentNodes(nodes).map((n) => norm(n.name));
  if (lines.length > GREETING_LINES) return true;
  return lines.some((l) => !GREETING.test(l));
}

export const newMarker = (id: string = crypto.randomUUID().slice(0, 6)): string => "Harness-Studio chat " + id;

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
export const perProject = (nodes: UiaNode[]): boolean => {
  const inside = nodes.filter((n) => CLICKABLE.has(n.type) && NEW_CHAT_IN.test(norm(n.name)));
  // Entries that do not say which project ("New conversation in project"), beside a plain "New conversation": that one is used, and the
  // project it shows by the message box is checked before anything is sent (own-project.ts).
  if (inside.length > 0 && inside.every((n) => UNNAMED_PROJECT.test(NEW_CHAT_IN.exec(norm(n.name))![1]!))) {
    return !nodes.some((n) => CLICKABLE.has(n.type) && n.enabled && NEW_CHAT_CONTROL.test(n.name) && !NEW_CHAT_IN.test(norm(n.name)));
  }
  return inside.length > 0;
};

/**
 * The control that starts a new chat. Where the app lists one per project, only the one for the harness's own folder (even when
 * it only shows on hover); else the remembered one, else any new-chat control (in view first, else scrolled away).
 */
export function newChatControl(nodes: UiaNode[], opts: { hint?: ControlHint | undefined; folder?: string | undefined } = {}): UiaNode | undefined {
  const { hint, folder } = opts;
  const find = (pred: (n: UiaNode) => boolean) => nodes.find((n) => visible(n) && n.enabled && pred(n)) ?? nodes.find((n) => n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1] && n.enabled && pred(n));
  const offers = (n: UiaNode) => CLICKABLE.has(n.type) && NEW_CHAT_CONTROL.test(n.name) && !/delete|remove|clear/i.test(n.name) && staysHome(n.name, folder);
  const remembered = (n: UiaNode) => hint !== undefined && n.type === hint.type && (hint.automationId !== "" ? n.automationId === hint.automationId : n.name === hint.name) && staysHome(n.name, folder);
  if (perProject(nodes)) return nodes.find((n) => n.enabled && offers(n) && NEW_CHAT_IN.test(norm(n.name))) ?? find((n) => CLICKABLE.has(n.type) && NEW_CHAT_OUTSIDE.test(norm(n.name)));
  const wanted = hint !== undefined ? remembered : offers;
  const relaxed = (n: UiaNode) => NEW_CHAT_CONTROL.test(n.name) && !/delete|remove|clear/i.test(n.name) && staysHome(n.name, folder);
  return find(wanted) ?? nodes.find((n) => n.enabled && wanted(n)) ?? nodes.find((n) => n.enabled && relaxed(n));
}

export async function ensureHarnessChat(
  driver: DesktopDriver,
  win: DesktopWindow,
  memory: ChatMemory | null,
  opts: { newChatShortcut?: string | null; newChatHint?: ControlHint; settleMs?: number; fresh?: boolean; folder?: string } = {},
): Promise<{ state: ChatState; control?: UiaNode; occupied?: boolean }> {
  const settleMs = opts.settleMs ?? 1200;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const look = (nodes: UiaNode[]): string => nodes.map((n) => n.type + ":" + norm(n.name)).join("|");
  let snap = await driver.snapshot(win);
  /** Waits for the view to change and then to stand still, at most the settle time: a quick app is not waited for. */
  const settle = async (): Promise<void> => {
    if (settleMs < 400) return wait(settleMs);
    const before = look(snap.nodes);
    const until = Date.now() + settleMs;
    let last = before;
    while (Date.now() < until) {
      await wait(120);
      const now = look((await driver.snapshot(win)).nodes);
      if (now !== before && now === last) return;
      last = now;
    }
  };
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
    // The app gave the chat a name of its own: found by its entry's fixed id, else by that name. A name can be another chat's
    // too, so it counts only when the chat's marker shows.
    const byId = memory.entry === undefined ? [] : snap.nodes.filter((n) => n.enabled && n.type === memory.entry!.type && n.automationId === memory.entry!.automationId).map((n) => ({ type: n.type, automationId: n.automationId, name: "", nth: 0 }));
    const byName = snap.nodes.filter((n) => n.enabled && TITLED.has(n.type) && (memory.titles ?? []).includes(norm(n.name))).slice(0, MAX_TITLES).map((n, i, all) => ({ type: n.type, automationId: n.automationId, name: norm(n.name), nth: all.slice(0, i).filter((o) => o.type === n.type && o.automationId === n.automationId && norm(o.name) === norm(n.name)).length }));
    for (const want of [...byId, ...byName]) {
      const node = snap.nodes.filter((n) => n.enabled && n.type === want.type && n.automationId === want.automationId && (want.name === "" || norm(n.name) === want.name))[want.nth];
      if (node === undefined) continue;
      if (!(await driver.invoke(win, snap.seq, node.id, { background: true }).then(() => true, () => false))) continue;
      // Its text can come in after the chat itself.
      for (let i = 0; i < 3; i++) {
        await settle();
        snap = await driver.snapshot(win);
        if (isOpen(snap.nodes, memory)) return { state: "reopened" };
      }
      // Made for an earlier prompt that never got into it: still empty, and still this app's own.
      if (want.name === "" && findInput(snap.nodes) !== null && !conversation(snap.nodes)) return { state: "reopened" };
    }
  }
  // The app stands on an empty chat already: another one would only leave this one behind.
  if (emptyChat(snap.nodes) && !perProject(snap.nodes)) {
    await settle();
    snap = await driver.snapshot(win);
    if (emptyChat(snap.nodes)) return { state: "new" };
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

  // A press is not proof. Every route is confirmed by the message box actually appearing; a press
  // that did nothing visible falls through to the next rung instead of being reported as a new chat.
  const opened = (): { state: ChatState; occupied?: boolean } | null => {
    if (findInput(snap.nodes) === null) return null;
    const lines = contentLines(snap.nodes);
    // Only asked after a new-chat control or key: a chat of the user's can keep such a title until the app has named it.
    return lines.length <= OCCUPIED_LINES || titledNew(snap.nodes) ? { state: "new" } : { state: "current", occupied: true };
  };

  /**
   * Presses a control the way it allows: its invoke/select/toggle pattern first, and only when it has
   * none a click on its own rectangle. A custom-drawn card is often a Pane: unreachable through a
   * pattern, still perfectly clickable, and refusing it is what used to end in "no message box found".
   */
  const press = async (n: UiaNode): Promise<void> => {
    try {
      await driver.invoke(win, snap.seq, n.id, { background: true });
      return;
    } catch {
      // No pattern: fall through to a point click, when the transport can do one.
    }
    if (driver.clickPoint !== undefined) await driver.clickPoint(win, snap.seq, n.id).catch(() => undefined);
  };

  if (control !== undefined) {
    const before = snap.nodes.map((n) => n.type + ":" + norm(n.name)).join("|");
    await press(control);
    await settle();
    snap = await driver.snapshot(win);
    const result = opened();
    // A press counts only when the screen changed and the composer is there: a click that bounced off
    // is not a new chat.
    if (result !== null && (snap.nodes.map((n) => n.type + ":" + norm(n.name)).join("|") !== before || result.state === "new")) {
      return { ...result, control } as { state: ChatState; control: UiaNode; occupied?: boolean };
    }
  } else if (perProject(snap.nodes)) {
    const lines = contentLines(snap.nodes);
    return { state: "current", occupied: lines.length > 0 };
  }

  // A ladder, each rung checked before the next: the shortcuts the desktop chat apps use, then a
  // side-bar expander (the new-chat control is often inside one). A rung only counts when the screen
  // actually changed and a message box is there to type into: a key that did nothing must not be
  // mistaken for a new chat, or the harness types into whatever conversation happens to be open.
  const shortcuts = [opts.newChatShortcut, "ctrl+shift+o", "ctrl+n", "ctrl+alt+n"].filter((s): s is string => typeof s === "string" && s !== "");
  const shape = (nodes: UiaNode[]): string => nodes.map((n) => n.type + ":" + norm(n.name)).join("|");
  for (const shortcut of shortcuts) {
    const before = shape(snap.nodes);
    // Kept behind the user's windows no key can be sent: nothing to wait for.
    if (!(await driver.press(win, shortcut).then(() => true, () => false))) continue;
    await settle();
    snap = await driver.snapshot(win);
    // Nothing moved: the app does not listen to this key, so the next rung is the honest answer.
    if (shape(snap.nodes) === before) continue;
    const result = opened();
    if (result !== null) return result;
    const expander = find((n) => CLICKABLE.has(n.type) && /(main )?menu|toggle (side|nav)|expand (side|nav)|sidebar|show (chat|history)/i.test(norm(n.name)));
    if (expander !== undefined) {
      await driver.invoke(win, snap.seq, expander.id, { background: true }).catch(() => undefined);
      await settle();
      snap = await driver.snapshot(win);
      const expanded = opened();
      if (expanded !== null) return expanded;
    }
  }
  // The last eye: what the screen shows but the tree does not. A new-chat card drawn on a canvas, or
  // a Chromium window with accessibility off, still has the words on screen; an OCR word box is a
  // rectangle that can be clicked. Only word boxes are used — never free-form coordinates.
  if (driver.ocrWindow !== undefined && driver.clickAt !== undefined) {
    const o = await driver.ocrWindow(win).catch(() => null);
    const words = o?.words ?? [];
    const hit = words.length > 0 ? findTextOnScreen(words, OCR_NEW_CHAT)[0] : undefined;
    if (hit !== undefined) {
      await driver.clickAt(win, [Math.round((hit.rect[0] + hit.rect[2]) / 2), Math.round((hit.rect[1] + hit.rect[3]) / 2)]).catch(() => undefined);
      await settle();
      snap = await driver.snapshot(win);
      const result = opened();
      if (result !== null) return { ...result, readVia: "ocr" } as { state: ChatState; occupied?: boolean };
    }
  }
  // Anything left over is the app's open conversation, and with no new-chat control it can only be
  // the user's: it is "current", and marked occupied so the caller never types into someone else's chat.
  // A greeting or a start screen ("How can I help today?") is not a conversation: those sit in the
  // middle of the window, while a conversation starts here and runs down.
  if (findInput(snap.nodes) !== null) return { state: "current", occupied: conversation(snap.nodes) };
  // An empty tree is an app that has not drawn anything yet, not the user's conversation: the open
  // (empty) chat can be used. Text with nowhere to type is a dead end.
  if (contentLines(snap.nodes).length === 0) return { state: "current", occupied: false };
  return { state: "lost", occupied: conversation(snap.nodes) };
}
