/**
 * The generic part of driving a chat window, as pure functions over a UI Automation snapshot: nothing here knows any app.
 * Finding the message box, the send button, what text is the conversation and which of it is new. Tests feed it snapshots.
 */
import { isQuotaNotice } from "../availability.js";
import type { UiaNode, DesktopWindow } from "./driver.js";

/** Whitespace collapsed, for comparing lines. */
export const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The part of the tree that is the conversation: when the window is a web view (Edge, Electron), its Document that holds the message
 * box, so a browser frame's own notices ("signed in to Edge") are not read as replies. Without a Document, the whole window.
 */
export function contentRegion(nodes: UiaNode[]): UiaNode[] {
  let best: UiaNode[] | null = null;
  nodes.forEach((d, i) => {
    if (d.type !== "Document") return;
    let end = i + 1;
    while (end < nodes.length && nodes[end]!.depth > d.depth) end++;
    const sub = nodes.slice(i + 1, end);
    if (!sub.some((n) => n.type === "Edit" && n.focusable && n.enabled && n.readOnly !== true && !SEARCHY.test(n.name))) return;
    if (best === null || sub.length < best.length) best = sub;
  });
  if (best !== null) return best;
  // A web view without a message box: still only its main content (the largest Document), never the browser frame or a dialog around it.
  let main: { area: number; sub: UiaNode[] } | null = null;
  nodes.forEach((d, i) => {
    if (d.type !== "Document") return;
    let end = i + 1;
    while (end < nodes.length && nodes[end]!.depth > d.depth) end++;
    const area = Math.max(0, d.rect[2] - d.rect[0]) * Math.max(0, d.rect[3] - d.rect[1]);
    if (main === null || area > main.area) main = { area, sub: nodes.slice(i + 1, end) };
  });
  return main === null ? nodes : (main as { sub: UiaNode[] }).sub;
}

/** A message's time stamp ("10:06 AM", "14:03"): app chrome around a message, never part of it. */
const CLOCK = /^\d{1,2}:\d{2}(:\d{2})?\s?([AP]M)?$/i;
/** The same as an age: "just now", "2 min ago". */
const AGE = /^(?:just now|(?:\d+|an?)\s?(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?|y|years?) ago)$/i;
/** An age in its shortest form ("2m"): only a stamp where a button of the message stands right beside it; it could be an answer. */
const SHORT_AGE = /^\d+\s?(?:s|m|min|h|d|w|mo|y)$/i;

/** Said to a screen reader when a long message is folded (Claude Desktop does it to the prompt), not part of any message. */
const FOLDED = /^message (collapsed|expanded)$/i;

/** What a chat's text is: the Text controls. Buttons, links, tabs, menus and the message box are chrome. */
export function contentLines(all: UiaNode[]): string[] {
  return contentNodes(all).map((n) => n.name.replace(/\r\n?/g, "\n").trim());
}

/** The controls under one control (the list is in reading order, each with its depth). */
export function under(nodes: UiaNode[], parent: UiaNode): UiaNode[] {
  const i = nodes.findIndex((n) => n.id === parent.id);
  if (i < 0) return [];
  let end = i + 1;
  while (end < nodes.length && nodes[end]!.depth > parent.depth) end++;
  return nodes.slice(i + 1, end);
}

/** The most an icon button measures, and stands away from the box it belongs to. */
const BESIDE_BOX_PX = 60;
/**
 * What is beside a chat's messages and never one of them: what is written in the message box (a draft, its grey hint), and, in a window
 * whose box is at the bottom, what is below it or in another column (a download's percentage, a status bar, the list of chats).
 */
function besideMessages(nodes: UiaNode[]): (n: UiaNode) => boolean {
  const box = findInput(nodes)?.node;
  if (box === undefined) return () => false;
  const inside = new Set(under(nodes, box).map((n) => n.id));
  // Messages come before the box in reading order, even where they are scrolled past it.
  const after = new Set(nodes.slice(nodes.findIndex((n) => n.id === box.id) + 1).map((n) => n.id));
  const [, top, , bottom] = box.rect;
  const shown = nodes.filter((n) => !n.offscreen);
  // The small buttons on its row (attach, voice) belong to the box: a message starts where they do, and a short answer ("42") can end
  // before the box's own text begins.
  const icons = shown.filter((n) => n.type === "Button" && n.rect[2] - n.rect[0] <= BESIDE_BOX_PX && n.rect[1] < bottom && n.rect[3] > top);
  const left = Math.min(box.rect[0], ...icons.filter((n) => n.rect[2] <= box.rect[0] + 2 && box.rect[0] - n.rect[2] <= BESIDE_BOX_PX).map((n) => n.rect[0]));
  const right = Math.max(box.rect[2], ...icons.filter((n) => n.rect[0] >= box.rect[2] - 2 && n.rect[0] - box.rect[2] <= BESIDE_BOX_PX).map((n) => n.rect[2]));
  const low = Math.max(...shown.map((n) => n.rect[3])), high = Math.min(...shown.map((n) => n.rect[1]));
  const atBottom = right - left > 100 && low > high && bottom - high > (low - high) * 0.7 && top > high;
  return (n) => inside.has(n.id) || (atBottom && n.rect[2] > n.rect[0] && ((n.rect[1] >= bottom - 2 && after.has(n.id)) || n.rect[2] <= left || n.rect[0] >= right));
}

/** The controls that make up the conversation text, with their names kept as shown. */
const within = (a: UiaNode["rect"], b: UiaNode["rect"]) => a[0] >= b[0] - 2 && a[1] >= b[1] - 2 && a[2] <= b[2] + 2 && a[3] <= b[3] + 2;
export function contentNodes(all: UiaNode[]): UiaNode[] {
  const nodes = contentRegion(all);
  const beside = besideMessages(nodes);
  const out: UiaNode[] = [];
  for (const n of nodes) {
    if (n.type !== "Text" || beside(n)) continue;
    // Text that is not shown (a screen-reader label such as "You said:" is 2 px wide, a line break has no size) is not conversation.
    if (n.rect[2] - n.rect[0] <= 4 || n.rect[3] - n.rect[1] <= 4) continue;
    const name = n.name.replace(/\r\n?/g, "\n").trim();
    if (name === "" || FOLDED.test(name) || CLOCK.test(name) || AGE.test(name) || (SHORT_AGE.test(name) && nodes.some((b) => b.type === "Button" && !b.offscreen && b.rect[0] >= n.rect[2] - 2 && b.rect[0] - n.rect[2] <= 40 && b.rect[1] < n.rect[3] && b.rect[3] > n.rect[1])) || (name.length <= 160 && SMALL_PRINT.test(name))) continue;
    // A frame that carries the words of the text inside it: the same words, once.
    const last = out[out.length - 1];
    if (last !== undefined && last.name === n.name && n.depth > last.depth && within(n.rect, last.rect)) continue;
    out.push(n);
  }
  return joinRows(withoutAds(out));
}

/** The line under a chat that says answers can be wrong ("Content generated by AI. Please verify important information."). */
const SMALL_PRINT = /^(content (is )?generated by ai\b|(this )?(content|response|answer)s? (is|are|was|were) ai[- ]generated|ai[- ]generated (content|response)?\b.{0,60}(verify|check|reference)|.{0,40}\b(can|may|might) (make mistakes|be (wrong|inaccurate|incorrect)|display inaccurate)\b.{0,80}(check|verify|double-check|info|sources|\.$|$))/i;

/** The label an app puts on an advertisement it shows in the chat. */
const AD_LABEL = /^(sponsored|advertisement|ad|ads|promoted)$/i;
/** The texts without advertisements: what stands on the label's row, and the few lines set right below it in the same card. */
function withoutAds(texts: UiaNode[]): UiaNode[] {
  const labels = texts.filter((n) => AD_LABEL.test(norm(n.name)));
  if (labels.length === 0) return texts;
  const gone = new Set<string>();
  for (const label of labels) {
    const row = texts.filter((n) => Math.abs(n.rect[1] - label.rect[1]) <= 6);
    for (const n of row) gone.add(n.id);
    const left = Math.min(...row.map((n) => n.rect[0])) - 40;
    let bottom = Math.max(...row.map((n) => n.rect[3]));
    const below = texts.filter((n) => !gone.has(n.id) && n.rect[1] >= bottom - 4 && n.rect[0] >= left).sort((a, b) => a.rect[1] - b.rect[1]);
    for (const n of below.slice(0, 3)) {
      if (n.rect[1] - bottom > 12 || n.rect[3] - n.rect[1] > 80) break;
      gone.add(n.id);
      bottom = n.rect[3];
    }
  }
  return texts.filter((n) => !gone.has(n.id));
}

/** Text only Harness-Studio writes into a chat: the first words of a prompt of its own. */
export const OWN_MESSAGE = /^(Task: .{0,130}? )?(Harness-Studio chat [0-9a-f]{4,}\b|\(This message comes from Harness-Studio)/;

/**
 * A line of text that the app draws in pieces (word by word while it is being written, coloured code, "Working" + " for 7s") is one line:
 * pieces on the same row that touch each other are put together, with a space only where one is shown.
 */
function joinRows(pieces: UiaNode[]): UiaNode[] {
  const out: UiaNode[] = [];
  for (const n of pieces) {
    const last = out[out.length - 1];
    const gap = last === undefined ? NaN : n.rect[0] - last.rect[2];
    const height = n.rect[3] - n.rect[1];
    if (last !== undefined && gap >= -3 && gap <= height * 0.6 && Math.abs(n.rect[1] - last.rect[1]) <= 5 && Math.abs(n.rect[3] - last.rect[3]) <= 5 && !last.name.includes("\n") && !n.name.includes("\n") && last.code === n.code) {
      const space = gap >= 3 || /\s$/.test(last.name) || /^\s/.test(n.name);
      out[out.length - 1] = { ...last, name: last.name.trimEnd() + (space ? " " : "") + n.name.trimStart(), rect: [last.rect[0], Math.min(last.rect[1], n.rect[1]), n.rect[2], Math.max(last.rect[3], n.rect[3])] };
    } else out.push(n);
  }
  return out;
}

/** Names of everything that is not conversation text, so a button label never ends up in a reply. */
export function chromeNames(nodes: UiaNode[]): Set<string> {
  const out = new Set<string>();
  for (const n of nodes) if (n.type !== "Text" && n.name.trim() !== "") out.add(norm(n.name));
  return out;
}

const SEARCHY = /search|find|filter|look ?up|address|url/i;
const PROMPTY = /prompt|message|ask|chat|reply|send|type|write|talk|question|enter|compose/i;
/** Editor class names used by the web chat apps' composers (prosemirror, Lexical, Slate, ql, CodeMirror, ACE). */
const EDITORISH = /prosemirror|lexical|slate|ql-editor|contenteditable|editor|composer|textarea|input/i;

export type ScreenKind = "loading" | "sign-in" | "landing" | "chat" | "unknown";

export interface ScreenState {
  kind: ScreenKind;
  /** Human-readable evidence, so a run can say why it decided what it did. */
  evidence: string[];
}

/** Single-line fields of a sign-in form: a prompt is never typed into one (nor is Enter pressed there). */
const CREDENTIALY = /e-?mail|user ?name|password|passcode|phone number|verification code|one-time|api.?key|access token/i;

export interface InputChoice {
  node: UiaNode;
  multiline: boolean;
  reasons: string[];
}

/**
 * The message input, found without knowing the app: a focusable, enabled, writable Edit (or a Document with a writable
 * value) that is not a password or search box. Multiline ones win, then the lowest on the window.
 */
/**
 * A message box that offers suggestions while typing ("@file", "/command") calls itself a combo box. A drop-down list is one too: only
 * one that can be written to and is named or built like a message box counts.
 */
const writableCombo = (n: UiaNode): boolean =>
  n.type === "ComboBox" && n.readOnly !== true && (n.readOnly === false || n.patterns?.includes("value") === true || n.patterns?.includes("text") === true) &&
  (PROMPTY.test(n.name) || PROMPTY.test(n.automationId) || EDITORISH.test(n.className)) && !/\b(model|agent|mode|language|effort)\b/i.test(n.name);

export function findInput(nodes: UiaNode[]): InputChoice | null {
  // A Document that is a whole page (the conversation, not the composer) is not a message box.
  const pageLike = new Set(nodes.filter((n) => n.type === "Document" && spansPage(n)).map((n) => n.id));
  // Any composer-like box, so a real input can vouch for a bare Document below it.
  const composerish = nodes.some(
    (n) =>
      (n.type === "Edit" || n.type === "Document") &&
      !n.offscreen &&
      n.enabled &&
      n.focusable &&
      (n.type === "Edit" || n.readOnly !== true) &&
      (PROMPTY.test(n.name) || PROMPTY.test(n.automationId) || EDITORISH.test(n.className)) &&
      !SEARCHY.test(n.name),
  );
  let best: { score: number; node: UiaNode; multiline: boolean; reasons: string[] } | null = null;
  for (const n of nodes) {
    if (n.type !== "Edit" && n.type !== "Document" && !writableCombo(n)) continue;
    if (!n.focusable || !n.enabled || n.offscreen) continue;
    if (n.readOnly === true) continue;
    // A `contenteditable` composer over UI Automation exposes TextPattern, not ValuePattern, so
    // `readOnly` is absent rather than false. Reject only a page-sized Document, or one whose
    // writability cannot be established and nothing else looks like a composer.
    if (n.type === "Document" && n.readOnly !== false) {
      const maybeComposer = EDITORISH.test(n.className) || PROMPTY.test(n.name) || PROMPTY.test(n.automationId);
      if (!maybeComposer && (pageLike.has(n.id) || !composerish)) continue;
    }
    if (SEARCHY.test(n.name) || SEARCHY.test(n.automationId)) continue;
    const width = n.rect[2] - n.rect[0];
    const height = n.rect[3] - n.rect[1];
    if (width <= 0 || height <= 0) continue;
    const reasons: string[] = [];
    const multiline = height >= 40 || /textarea|multiline|prosemirror|editor/i.test(n.className);
    if (!multiline && (CREDENTIALY.test(n.name) || CREDENTIALY.test(n.automationId))) continue;
    let score = n.rect[3];
    reasons.push("bottom edge at " + n.rect[3] + " px");
    if (multiline) {
      score += 400;
      reasons.push("multiline");
    }
    if (PROMPTY.test(n.name) || PROMPTY.test(n.automationId)) {
      score += 300;
      reasons.push("its name suggests a message box");
    }
    if (best === null || score > best.score) best = { score, node: n, multiline, reasons };
  }
  return best === null ? null : { node: best.node, multiline: best.multiline, reasons: best.reasons };
}

export interface InputSignature {
  type: string;
  automationId: string;
  name: string;
  className: string;
  multiline: boolean;
}

export const signatureOf = (c: InputChoice): InputSignature => ({ type: c.node.type, automationId: c.node.automationId, name: c.node.name, className: c.node.className, multiline: c.multiline });

/** A Document is page-sized unless it is a small box (a composer inside the page). */
function spansPage(node: UiaNode): boolean {
  const width = node.rect[2] - node.rect[0];
  const height = node.rect[3] - node.rect[1];
  return width >= 900 || height >= 600;
}

/**
 * What screen the window is on, without knowing the app.
 *
 * This replaces "is there an Edit?" as the readiness test: an app showing "select new chat" or a
 * history list is on a *landing* screen, not ready and not loading. Saying so lets the caller act
 * (open a chat) instead of waiting 45 seconds and then reporting that no message box exists.
 */
export function classifyScreen(nodes: UiaNode[]): ScreenState {
  const evidence: string[] = [];
  const text = nodes
    .filter((n) => n.type === "Text" || n.type === "Edit" || n.type === "Document")
    .map((n) => n.name + " " + n.value)
    .join(" ");
  if (findInput(nodes) !== null) {
    evidence.push("a writable message box is present");
    return { kind: "chat", evidence };
  }
  if (/\b(loading|connecting|starting up|please wait|setting up|launching|hang tight|signing in)\b/i.test(text)) {
    evidence.push("the window says it is still loading or signing in");
    return { kind: "loading", evidence };
  }
  if (/\b(sign in|log in|sign up|create account|continue with (google|apple|microsoft|email))\b/i.test(text) && !findInput(nodes)) {
    evidence.push("the window is asking to sign in");
    return { kind: "sign-in", evidence };
  }
  const offersNewChat = nodes.some(
    (n) => n.enabled && NEW_CHAT_ISH.test(n.name) && (/button|menuitem|hyperlink|listitem|tabitem|splitbutton/i.test(n.type) || n.focusable),
  );
  const historyish = /recent|history|chats|conversations|threads|today|yesterday|previous/i.test(text);
  if (offersNewChat || historyish) {
    if (offersNewChat) evidence.push("a control offers a new chat");
    if (historyish) evidence.push("a list of past chats is showing");
    return { kind: "landing", evidence };
  }
  return { kind: "unknown", evidence: ["no message box and no recognisable landing screen"] };
}

/** New-chat wording an app uses on a landing screen (looser than the exact control matcher). */
const NEW_CHAT_ISH = /(new|start|create)(\s+a)?\s+(chat|conversation|session|thread)|^new$|^\+$|^plus$|ask (gemini|chatgpt|claude|copilot)|get started/i;

/** Can this node be asked to act? Widened from a type list: anything focusable and enabled is worth trying. */
export function isActionable(n: UiaNode): boolean {
  if (!n.enabled) return false;
  if (n.type === "Button" || n.type === "MenuItem" || n.type === "Hyperlink" || n.type === "ListItem" || n.type === "TabItem" || n.type === "TreeItem" || n.type === "SplitButton") return true;
  // Custom-drawn cards and panes expose no name of their own unless they are promoted to controls.
  return n.focusable && n.name.trim() !== "";
}

/** The stored profile's input, found again in a new snapshot (automation id, else name, else class), lowest first. */
export function matchInput(sig: InputSignature, nodes: UiaNode[]): UiaNode | null {
  const pool = nodes.filter((n) => n.type === sig.type && n.focusable && n.enabled && n.readOnly !== true && n.rect[2] > n.rect[0]);
  const by = (pred: (n: UiaNode) => boolean) => pool.filter(pred).sort((a, b) => b.rect[3] - a.rect[3])[0] ?? null;
  if (sig.automationId !== "") {
    const hit = by((n) => n.automationId === sig.automationId);
    if (hit !== null) return hit;
  }
  if (sig.name !== "") {
    const hit = by((n) => norm(n.name).toLowerCase() === norm(sig.name).toLowerCase());
    if (hit !== null) return hit;
  }
  if (sig.className !== "") return by((n) => n.className === sig.className && !SEARCHY.test(n.name));
  return null;
}

/**
 * Finds on-screen text from OCR word boxes. This is the fallback eye: when the accessibility tree
 * exposes nothing invokable (a canvas, a custom-drawn card, a Chromium window with accessibility
 * off) the words are still on screen, and a word box is a rectangle that can be clicked at its
 * centre. Returns the union of the words that matched, so "New chat" matches whether the engine
 * split it into two words or one.
 */
export interface OcrHit {
  text: string;
  rect: [number, number, number, number];
  /** How many OCR words made up the match. */
  words: number;
}

export function findTextOnScreen(words: Array<{ text: string; rect: [number, number, number, number] }>, pattern: RegExp): OcrHit[] {
  const hits: OcrHit[] = [];
  /** Longest label a control has in practice; stops "New chat" absorbing the next line's text. */
  const MAX_WORDS = 6;
  for (let i = 0; i < words.length; i++) {
    const first = words[i]!;
    // Words are grouped by line: a label never spans a line break, and OCR emits words left to right.
    const height = Math.max(1, first.rect[3] - first.rect[1]);
    let text = first.text;
    let rect = first.rect;
    let n = 1;
    for (let j = i + 1; j <= i + MAX_WORDS && j < words.length; j++) {
      const next = words[j]!;
      if (Math.abs(next.rect[1] - rect[1]) > height * 1.5) break;
      const joined = text + " " + next.text;
      // A label matches when the whole joined text matches. A single word also matches on its own,
      // so "New" is still a hit when the next word is unrelated ("Settings").
      if (!pattern.test(joined)) break;
      text = joined;
      rect = [Math.min(rect[0], next.rect[0]), Math.min(rect[1], next.rect[1]), Math.max(rect[2], next.rect[2]), Math.max(rect[3], next.rect[3])];
      n++;
    }
    if (pattern.test(text)) hits.push({ text, rect, words: n });
  }
  return hits;
}

/** Buttons that must never be pressed to send a message. */
const NOT_SEND = /attach|upload|voice|dictat|micro|record|add|plus|more|option|menu|setting|stop|cancel|regenerat|retry|try again|redo|copy|share|search|new chat|history|sign|log ?in|delete|remove|clear|like|thumb|feedback|speak|read aloud|edit|tool|model|plugin|extension|\bapps?\b|library|prompt|template|shortcut|upgrade|help|close|minimi|maximi|back|forward|reload|refresh|choose|select|switch|agent|project|folder|workspace|branch|session|context|toggle|jump|details|\b[a-z]:/i;
const SEND_NAME = /^(send|submit)\b|^(ask|go|run)$|^(ask|run) (prompt|message|now)\b|send (message|prompt)/i;
/** Whether a button's name says that it sends. */
export const namesSend = (name: string): boolean => SEND_NAME.test(name.trim());

export interface SendButton {
  node: UiaNode;
  basis: "name" | "position";
}

/** How much bigger than an icon a button beside the message box may be and still be the send control (a wide text button is a toolbar or a menu). */
const ICON_PX = 64;
/** How far to the right of the box, or below it, a send icon sits. */
const RIGHT_GAP_PX = 40;
const BELOW_GAP_PX = 24;

/**
 * Enabled buttons that could send, by name first and then by being an icon at the box's right end or right under it.
 * A wide named button ("Plugins", "Search", a model picker) is a toolbar control, never the send arrow.
 */
export function sendButtons(nodes: UiaNode[], input: UiaNode): SendButton[] {
  const buttons = nodes.filter((n) => n.type === "Button" && n.enabled && !n.offscreen && n.rect[2] > n.rect[0] && !NOT_SEND.test(n.name));
  const named = buttons.filter((b) => SEND_NAME.test(b.name.trim())).map((node) => ({ node, basis: "name" as const }));
  const [il, it, ir, ib] = input.rect;
  const near = buttons
    // A send button beside the box is an icon or a short word; a long or numbered name is a picker (an agent, a model).
    .filter((b) => !SEND_NAME.test(b.name.trim()) && b.focusable && b.name.trim().length <= 16 && !/\d/.test(b.name))
    // An icon, not a labelled toolbar button.
    .filter((b) => b.rect[2] - b.rect[0] <= ICON_PX && b.rect[3] - b.rect[1] <= ICON_PX)
    .filter((b) => {
      const [l, t, r, bt] = b.rect;
      // Its vertical centre is in the box's row: it belongs to the composer.
      const centre = (t + bt) / 2;
      const sameRow = centre >= it - 12 && centre <= ib + 12;
      const rightOf = sameRow && l >= ir - 8 && l - ir <= RIGHT_GAP_PX && r > il;
      // Or it sits directly under the box, at its right end (a send bar under the composer).
      const below = t >= ib - 4 && t - ib <= BELOW_GAP_PX && r > ir - 120 && l <= ir + RIGHT_GAP_PX;
      return rightOf || below;
    })
    .map((b) => ({ node: b, dist: Math.hypot(b.rect[0] - ir, b.rect[1] - it) }))
    .sort((a, b) => a.dist - b.dist)
    .map((x) => ({ node: x.node, basis: "position" as const }));
  return [...named, ...near];
}

/** A transient status line an app shows while it works ("Starting chat", "Thinking..."): it is progress, never the answer. */
export const TRANSIENT_STATUS = /^(starting( chat| up)?|thinking|loading|connecting|reconnecting( \d+ ?\/ ?\d+)?|retrying( \d+ ?\/ ?\d+)?|generating( response)?|working|reasoning|preparing|waiting|searching|sending)( for (\d+ ?(h|m|min|s|sec|seconds?|minutes?) ?)+)?[ .…]*$/i;
/** "Attempt 2 - retrying in 1s · ECONNRESET: …": the app could not reach its model and tries again. The number is the attempt it is on. */
const RETRY_NOTICE = /^attempt (\d+)\b.{0,20}\bretry/i;
/** The rest of "Working for 7s", when the app shows it as a text of its own. */
const FOR_TIME = /^for (\d+ ?(h|m|min|s|sec|seconds?|minutes?) ?)+$/i;
/** "Processed 5s", "Thought for 12 seconds": the clock over a reply. It runs before there is any answer under it. */
const CLOCK_LINE = /^(processed|processing|thought|worked|ran|elapsed)( for)? (\d+ ?(h|m|min|s|sec|seconds?|minutes?) ?)+$/i;
/** "Getting your workspace started…": the app is still opening the chat, and what it held before is not drawn yet. */
const OPENING_LINE = /^(getting|loading|opening|restoring|setting up|preparing|starting|connecting|resuming|fetching)\b.{0,60}(…|\.\.\.)$/i;
/** "Wait for this conversation to finish, or stop it to continue.": the message is kept back until an earlier one is answered. */
const HELD_LINE = /^wait(ing)? for (this|the|your|a) .{0,40}\bto (finish|complete|end)\b/i;
/** "Checking delivery · server didn't answer in time": the app is not sure yet that the message arrived, and looks. */
const DELIVERY_LINE = /^(checking|verifying|confirming|awaiting|waiting for) (delivery|the (server|connection|response)|(server|connection)|confirmation)\b.{0,80}$/i;
/** "Freebuff 0.0.212 installs when idle. Waiting for work to finish.", "Update ready. Restart to install": the app about itself. */
const UPDATE_LINE = /^(?=.{0,160}$)(.{0,40}\bv?\d+\.\d+(\.\d+)?\b.{0,24}\b(installs?|installing|will (be )?install(ed)?|is ready|ready to install|downloaded)\b|(a |an |new )*(update|version) (is )?(available|ready|downloaded|installing)\b|(restart|relaunch|quit) (the app |now )?to (update|install)\b|waiting for (the )?work to finish\b)/i;
const isTransient = (text: string): boolean => text.split(/\r?\n/).every((l) => UPDATE_LINE.test(l.trim()) || DELIVERY_LINE.test(l.trim()) || TRANSIENT_STATUS.test(l.trim()) || FOR_TIME.test(l.trim()) || RETRY_NOTICE.test(l.trim()) || OPENING_LINE.test(l.trim()) || HELD_LINE.test(l.trim()) || CLOCK_LINE.test(l.trim()));

/** The app shows that it is still opening the chat. */
export const stillOpening = (nodes: UiaNode[]): boolean => nodes.some((n) => n.type === "Text" && !n.offscreen && OPENING_LINE.test(n.name.trim()));

/** The attempt the app says it is on after failing to reach its model, with the reason it gives, or null. */
export function retryNotice(nodes: UiaNode[]): { attempt: number; reason: string } | null {
  let found: { attempt: number; reason: string } | null = null;
  for (const n of nodes) {
    if (n.offscreen || (n.type !== "Text" && n.type !== "StatusBar")) continue;
    const m = RETRY_NOTICE.exec(n.name.trim());
    if (m === null) continue;
    const reason = n.name.includes("·") ? n.name.slice(n.name.indexOf("·") + 1).trim() : "";
    if (found === null || reason.length > found.reason.length) found = { attempt: Number(m[1]), reason };
  }
  return found;
}

/** A line saying the app refuses to answer because a limit was used up ("You've used today's free messages", "rate limit reached"): the answer will never come, and what follows is interface text. */
export const LIMIT_TEXT = /(used (up )?(all |your |today.?s )?(free )?(messages|requests|prompts|credits)|(daily|usage|rate|message|free|monthly) (limit|quota)|(reached|hit|exceeded|exhausted) (the |your )?(daily |usage |message |free |monthly )?(limit|quota)|out of (free )?(messages|credits)|run out of (free )?(messages|credits)|upgrade to (continue|keep)|too many requests|quota (exceeded|exhausted))/i;

/** The app's own report that its service turned the request down for money ("unexpected status 402 Payment Required: …"): often a long line with an address in it. */
export const PAYMENT_ERROR = /(unexpected status|status code|http( error)?|error)\s*:?\s*402\b|\binsufficient (credits|balance|funds|quota)\b/i;

/** The app cannot use the model that is chosen in it: another one has to be picked, and what it says is not an answer. */
const MODEL_REFUSED = /\bmodel\b.{0,60}\b(is|was|are)? ?(currently |temporarily |no longer )?(unavailable|not available|unsupported|not supported|deprecated|not found|disabled)\b|check your model selection|(select|choose|pick) (a|another|a different) model/i;
/** The account behind the chosen model cannot be used (another provider's model in the same app may well be). */
const ACCOUNT_REFUSED = /\b(organi[sz]ation|account|workspace|subscription|api key)\b.{0,20}\b(is|has been|was)\b.{0,12}\b(paused|suspended|disabled|deactivated|blocked|invalid|expired)\b|check your (account )?(balance|billing)|\b(invalid|missing|incorrect|no) api key\b/i;
/** Nothing but an error's name. */
const ONLY_ERROR = /^(error\W*)?(bad request|unauthori[sz]ed|forbidden|payment required|internal server error|bad gateway|service unavailable|provider returned error)\W*$/i;
/** The whole reply is the app saying so (a real answer may mention such words among many others). */
export const refusesModel = (reply: string): boolean => {
  const lines = [...new Set(reply.split("\n").map((l) => l.trim()).filter((l) => l !== ""))];
  const said = lines.join(" ");
  return lines.length > 0 && said.length < 400 && (MODEL_REFUSED.test(said) || ACCOUNT_REFUSED.test(said) || lines.every((l) => ONLY_ERROR.test(l)));
};

const CONNECTION_ERROR = /^\W*(error\W+)?((ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b|(typeerror: )?(fetch failed|failed to fetch)\b|socket hang up|network error\b|unable to connect\b|(the )?socket connection was closed\b|connection (error|refused|reset|timed out)\b)/i;
/** An app's own notice in full sentences: "The local engine took too long to respond. Try again.", "X could not reach its servers. Check your internet connection…". */
const SERVICE_NOTICE = new RegExp(
  "^\\W*(sorry\\W+)?(" +
    "((the|our|your|this) )?[\\w .-]{0,40}\\b(engine|servers?|service|connection|request|response|stream|model|provider)\\b (took too long|timed out|did ?n[o'’]t (respond|answer|reply)|did not (respond|answer|reply)|is not responding|is (currently |temporarily )?(overloaded|busy|unavailable|down)|was (lost|interrupted))" +
    "|[\\w .-]{1,40} (could not|couldn't|cannot|can't|is unable to|was unable to|failed to) (reach|connect to|contact) (its|our|the) (servers?|service|backend|engine|provider)" +
    "|(something went wrong|an (unexpected |unknown |internal )?error (has )?occurred|network connection (failed|lost|error))" +
  ")", "i");
const NOTICE_ADVICE = /\b(try again|retry|please check your|check your (internet|network|connection)|come back later)\b|\b(reference|request id|error id|code)\W+[0-9a-f-]{8,}/i;
/** The whole reply is the app saying it could not reach its service. */
export const couldNotConnect = (reply: string): boolean => {
  // "Completed 1m14s" above it is the app's own heading.
  const said = reply.trim().replace(/^(completed|finished|worked for|thought for|failed)\b[^\n]{0,24}\n/i, "").trim();
  return said.length < 400 && (CONNECTION_ERROR.test(said) || (!said.includes("`") && SERVICE_NOTICE.test(said) && NOTICE_ADVICE.test(said)));
};

/** The line in which the app says it will not answer (a used-up limit or a payment), or null. */
export function refusalLine(lines: string[]): string | null {
  const line = lines.find((l) => (l.length < 240 && LIMIT_TEXT.test(l)) || (l.length < 600 && PAYMENT_ERROR.test(l)));
  if (line !== undefined) return line;
  // Other words for it count only where they are about all the app says: a long answer may talk about quotas.
  return lines.reduce((n, l) => n + l.length, 0) < 600 ? (lines.find((l) => isQuotaNotice(l)) ?? null) : null;
}

/**
 * The app took the message and is still handing it over: it shows it is working, or its Send button went dead while the text is
 * still in the box. Nothing else should be pressed yet.
 */
export function looksSubmitting(nodes: UiaNode[]): boolean {
  return looksBusy(nodes) || sendIsOff(nodes);
}

/** The app shows its Send button but it cannot be pressed (yet). */
export function sendIsOff(nodes: UiaNode[]): boolean {
  const sends = nodes.filter((n) => n.type === "Button" && !n.offscreen && SEND_NAME.test(n.name.trim()));
  return sends.length > 0 && sends.every((n) => !n.enabled);
}

const AGENT_BUSY = /^(?:the )?(?:agent|assistant|ai|model) (?:is )?(?:working|thinking|running|responding|typing|generating)[ .\u2026]*$/i;
const STOPS = /^(stop|stop (generating|streaming|response|answer|responding)|cancel (generation|response))$/i;
/** The key written after a button's name: "Cancel (Ctrl+D)". A plain "Cancel" belongs to any box; one with a key, to what is running. */
const KEY_HINT = /\s*\((?:(?:ctrl|cmd|alt|shift|\u2318|\u2303)\s?\+?\s?\S{1,9}|esc)\)$/i;
/** The chat is still working: a visible Stop / Cancel-generating button, or a transient status line ("Starting chat"). */
export function looksBusy(nodes: UiaNode[]): boolean {
  if (nodes.some((n) => n.type === "Text" && !n.offscreen && HELD_LINE.test(n.name.trim()))) return true;
  // What it tells a screen reader, however small it is drawn.
  if (nodes.some((n) => n.type === "Text" && !n.offscreen && AGENT_BUSY.test(n.name.trim()))) return true;
  if (nodes.some((n) => n.type === "Button" && n.enabled && !n.offscreen && (STOPS.test(n.name.trim().replace(KEY_HINT, "")) || (KEY_HINT.test(n.name.trim()) && /^cancel\b/i.test(n.name.trim()))))) return true;
  const status = nodes.filter((n) => n.type === "Text" && !n.offscreen && isTransient(n.name));
  if (status.length === 0) return false;
  // "Thinking" stays above a finished answer as the heading of its thoughts (OpenCode): only one with no answer under it is news.
  const place = new Map(nodes.map((n, i) => [n.id, i]));
  const said = contentNodes(nodes).filter((n) => !isTransient(n.name));
  return status.some((s) => !said.some((n) => place.get(n.id)! > place.get(s.id)! && n.rect[1] >= s.rect[3] - 4));
}

/** A prompt line as the app may echo it: a whole line of it, the whole prompt, or a long piece of it. */
function echoOf(promptNorm: string, promptLines: Set<string>, line: string): boolean {
  const n = norm(line);
  if (n === "") return false;
  if (n === promptNorm || promptLines.has(n)) return true;
  return n.length >= 30 && promptNorm.includes(n);
}

/** Only the letters and digits: an app that draws a message with formatting drops marks and line breaks, not words. */
const lettersOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** The whole prompt stands in this text, however the app formats it. */
export const holdsPrompt = (text: string, prompt: string): boolean => { const p = lettersOf(prompt); return p !== "" && lettersOf(text).includes(p); };

export interface Extracted {
  /** The new text, in the order it appears. */
  text: string;
  lines: string[];
  /** The prompt's echo was found in the conversation, and only text after it was taken. */
  echoFound: boolean;
}

/**
 * What the chatbot said: the lines that are new since `before`, after the echo of the prompt where it can be seen, without
 * the prompt itself and without chrome (button and link labels). A reply that equals a piece of the prompt (PONG in
 * "Reply with one word: PONG") is kept: only whole prompt lines count as the echo.
 */
export function extractReply(before: string[], after: string[], prompt: string, chrome: Set<string>): Extracted {
  const promptNorm = norm(prompt);
  const promptLines = new Set(prompt.split(/\r?\n/).map(norm).filter((l) => l !== ""));
  const base = new Map<string, number>();
  for (const l of before) base.set(norm(l), (base.get(norm(l)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const fresh: boolean[] = [];
  let lastEcho = -1;
  after.forEach((line, i) => {
    const key = norm(line);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    fresh.push(count > (base.get(key) ?? 0));
    if (fresh[i] && (echoOf(promptNorm, promptLines, line) || (OWN_MESSAGE.test(key) && holdsPrompt(line, prompt)))) lastEcho = i;
  });
  // Long chats unload old turns: an answer that says the same as one of them is new all the same, though it is not there more often.
  const lastOwn = before.reduce((last, l, i) => (OWN_MESSAGE.test(norm(l)) ? i : last), -1);
  if (lastEcho >= 0 && lastOwn >= 0) {
    const older = new Map<string, number>();
    for (const l of before.slice(0, lastOwn)) older.set(norm(l), (older.get(norm(l)) ?? 0) + 1);
    for (const l of after.slice(0, lastEcho)) if (older.has(norm(l))) older.set(norm(l), older.get(norm(l))! - 1);
    for (let i = lastEcho + 1; i < after.length; i++) if ((older.get(norm(after[i]!)) ?? 0) > 0) fresh[i] = true;
  }
  const lines: string[] = [];
  after.forEach((line, i) => {
    if (!fresh[i] || i <= lastEcho) return;
    if (echoOf(promptNorm, promptLines, line)) return;
    if (chrome.has(norm(line))) return;
    if (isTransient(line)) return;
    // An older prompt of the harness that the app draws only now (it was still loading its chat) is not what the chatbot said.
    if (OWN_MESSAGE.test(norm(line))) return;
    lines.push(line);
  });
  // A screen-reader announcement of a line that is also shown ("Response complete: PONG" beside "PONG") is not a second line.
  const kept = lines.filter((l) => {
    const m = /^([^:]{1,40}): (.+)$/s.exec(norm(l));
    return !(m !== null && m[1]!.split(" ").length <= 4 && lines.some((o) => o !== l && norm(o) === m[2]));
  });
  // A percentage on a line of its own under the answer is the app's gauge (how full its context is), unless the answer leads up to it.
  while (kept.length > 1 && GAUGE.test(norm(kept.at(-1)!)) && !norm(kept.at(-2)!).endsWith(":")) kept.pop();
  return { text: kept.join("\n").trim(), lines: kept, echoFound: lastEcho >= 0 };
}
const GAUGE = /^\d{1,3}([.,]\d+)? ?%$/;

/** The window to talk to: visible, big enough to hold a chat, the largest first. */
export function chooseWindow(windows: DesktopWindow[]): DesktopWindow | null {
  const area = (w: DesktopWindow) => Math.max(0, w.rect[2] - w.rect[0]) * Math.max(0, w.rect[3] - w.rect[1]);
  return windows.filter((w) => w.visible && w.hwnd !== 0 && (w.rect[2] - w.rect[0]) >= 200 && (w.rect[3] - w.rect[1]) >= 200).sort((a, b) => area(b) - area(a))[0] ?? null;
}

/** Whether the prompt left the message box: its value no longer holds it, or (no value to read) it appears in the conversation. */
export function looksSent(promptKey: string, inputValue: string | null, linesBefore: string[], linesAfter: string[]): boolean {
  if (inputValue !== null) return !norm(inputValue).startsWith(promptKey);
  const count = (lines: string[]) => lines.filter((l) => norm(l).includes(promptKey)).length;
  return count(linesAfter) > count(linesBefore);
}

/**
 * The message stands in the conversation (not in the message box, whose own text can be listed as text too) more often than before:
 * it was sent, whatever the box still says. Some apps keep the draft in the box, or build a new box, while they start a conversation.
 */
export function shownAsSent(promptKey: string, before: UiaNode[], after: UiaNode[], boxes: UiaNode[], whole = ""): boolean {
  if (promptKey.length < 8) return false;
  const inBox = (n: UiaNode) => boxes.some((b) => n.rect[0] >= b.rect[0] - 4 && n.rect[2] <= b.rect[2] + 4 && n.rect[1] >= b.rect[1] - 4 && n.rect[3] <= b.rect[3] + 4);
  const count = (nodes: UiaNode[]) => contentNodes(nodes).filter((n) => !inBox(n) && norm(n.name).includes(promptKey) && (whole === "" || holdsPrompt(n.name, whole))).length;
  return count(after) > count(before);
}

/** A reply that was echoed `<tool_call>` text of the prompt itself is never a command: those blocks are cut out of a reply. */
export function withoutEchoedCalls(reply: string, prompt: string): string {
  const blocks = new Set([...prompt.matchAll(/<tool_call>[\s\S]*?<\/tool_call>/g)].map((m) => norm(m[0])));
  if (blocks.size === 0) return reply;
  return reply.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, (m) => (blocks.has(norm(m)) ? "" : m));
}
