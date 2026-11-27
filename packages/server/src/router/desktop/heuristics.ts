/**
 * The generic part of driving a chat window, as pure functions over a UI Automation snapshot: nothing here knows any app.
 * Finding the message box, the send button, what text is the conversation and which of it is new. Tests feed it snapshots.
 */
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

/** What a chat's text is: the Text controls. Buttons, links, tabs, menus and the message box are chrome. */
export function contentLines(all: UiaNode[]): string[] {
  const nodes = contentRegion(all);
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type !== "Text") continue;
    // Text that is not shown (a screen-reader label such as "You said:" is 2 px wide, a line break has no size) is not conversation.
    if (n.rect[2] - n.rect[0] <= 4 || n.rect[3] - n.rect[1] <= 4) continue;
    const name = n.name.replace(/\r\n?/g, "\n").trim();
    if (name !== "" && !CLOCK.test(name)) out.push(name);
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
export function findInput(nodes: UiaNode[]): InputChoice | null {
  let best: { score: number; node: UiaNode; multiline: boolean; reasons: string[] } | null = null;
  for (const n of nodes) {
    if (n.type !== "Edit" && n.type !== "Document") continue;
    if (!n.focusable || !n.enabled || n.offscreen) continue;
    if (n.readOnly === true) continue;
    if (n.type === "Document" && n.readOnly !== false) continue;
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

/** Buttons that must never be pressed to send a message. */
const NOT_SEND = /attach|upload|voice|dictat|micro|record|add|plus|more|option|menu|setting|stop|cancel|regenerat|retry|try again|redo|copy|share|search|new chat|history|sign|log ?in|delete|remove|clear|like|thumb|feedback|speak|read aloud|edit|tool|model|upgrade|help|close|minimi|maximi|back|forward|reload|refresh|choose|select|switch|agent|project|folder|workspace|branch|session|context|toggle|jump|details|\b[a-z]:/i;
const SEND_NAME = /^(send|submit|ask|go|run)\b|send (message|prompt)|^send$/i;

export interface SendButton {
  node: UiaNode;
  basis: "name" | "position";
}

/** Enabled buttons that could send, by name first and then by being the focusable button right of or below the input. */
export function sendButtons(nodes: UiaNode[], input: UiaNode): SendButton[] {
  const buttons = nodes.filter((n) => n.type === "Button" && n.enabled && !n.offscreen && n.rect[2] > n.rect[0] && !NOT_SEND.test(n.name));
  const named = buttons.filter((b) => SEND_NAME.test(b.name.trim())).map((node) => ({ node, basis: "name" as const }));
  const [il, it, ir, ib] = input.rect;
  const near = buttons
    // A send button beside the box is an icon or a short word; a long or numbered name is a picker (an agent, a model).
    .filter((b) => !SEND_NAME.test(b.name.trim()) && b.focusable && b.name.trim().length <= 16 && !/\d/.test(b.name))
    .filter((b) => {
      const [l, t, r, bt] = b.rect;
      const rightOf = l >= ir - 8 && t < ib && bt > it;
      const below = t >= ib - 4 && t - ib <= 120 && r > il;
      return rightOf || below;
    })
    .map((b) => ({ node: b, dist: Math.hypot(b.rect[0] - ir, b.rect[1] - it) }))
    .sort((a, b) => a.dist - b.dist)
    .map((x) => ({ node: x.node, basis: "position" as const }));
  return [...named, ...near];
}

/** A transient status line an app shows while it works ("Starting chat", "Thinking..."): it is progress, never the answer. */
export const TRANSIENT_STATUS = /^(starting( chat| up)?|thinking|loading|connecting|reconnecting( \d+ ?\/ ?\d+)?|retrying( \d+ ?\/ ?\d+)?|generating( response)?|working|reasoning|preparing|waiting|searching|sending)[ .…]*$/i;
const isTransient = (text: string): boolean => text.split(/\r?\n/).every((l) => TRANSIENT_STATUS.test(l.trim()));

/** A line saying the app refuses to answer because a limit was used up ("You've used today's free messages", "rate limit reached"): the answer will never come, and what follows is interface text. */
export const LIMIT_TEXT = /(used (up )?(all |your |today.?s )?(free )?(messages|requests|prompts|credits)|(daily|usage|rate|message|free|monthly) (limit|quota)|(reached|hit|exceeded|exhausted) (the |your )?(daily |usage |message |free |monthly )?(limit|quota)|out of (free )?(messages|credits)|run out of (free )?(messages|credits)|upgrade to (continue|keep)|too many requests|quota (exceeded|exhausted))/i;

/** The app's own report that its service turned the request down for money ("unexpected status 402 Payment Required: …"): often a long line with an address in it. */
export const PAYMENT_ERROR = /(unexpected status|status code|http( error)?|error)\s*:?\s*402\b|\binsufficient (credits|balance|funds|quota)\b/i;

/** The line in which the app says it will not answer (a used-up limit or a payment), or null. */
export function refusalLine(lines: string[]): string | null {
  return lines.find((l) => (l.length < 240 && LIMIT_TEXT.test(l)) || (l.length < 600 && PAYMENT_ERROR.test(l))) ?? null;
}

/**
 * The app took the message and is still handing it over: it shows it is working, or its Send button went dead while the text is
 * still in the box. Nothing else should be pressed yet.
 */
export function looksSubmitting(nodes: UiaNode[]): boolean {
  return looksBusy(nodes) || nodes.some((n) => n.type === "Button" && !n.enabled && !n.offscreen && SEND_NAME.test(n.name.trim()));
}

/** The chat is still working: a visible Stop / Cancel-generating button, or a transient status line ("Starting chat"). */
export function looksBusy(nodes: UiaNode[]): boolean {
  return nodes.some((n) => (n.type === "Button" && n.enabled && !n.offscreen && /^(stop|stop (generating|streaming|response|answer|responding)|cancel (generation|response))$/i.test(n.name.trim())) || (n.type === "Text" && !n.offscreen && isTransient(n.name)));
}

/** A prompt line as the app may echo it: a whole line of it, the whole prompt, or a long piece of it. */
function echoOf(promptNorm: string, promptLines: Set<string>, line: string): boolean {
  const n = norm(line);
  if (n === "") return false;
  if (n === promptNorm || promptLines.has(n)) return true;
  return n.length >= 30 && promptNorm.includes(n);
}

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
    if (fresh[i] && echoOf(promptNorm, promptLines, line)) lastEcho = i;
  });
  const lines: string[] = [];
  after.forEach((line, i) => {
    if (!fresh[i] || i <= lastEcho) return;
    if (echoOf(promptNorm, promptLines, line)) return;
    if (chrome.has(norm(line))) return;
    if (isTransient(line)) return;
    lines.push(line);
  });
  // A screen-reader announcement of a line that is also shown ("Response complete: PONG" beside "PONG") is not a second line.
  const kept = lines.filter((l) => {
    const m = /^([^:]{1,40}): (.+)$/s.exec(norm(l));
    return !(m !== null && m[1]!.split(" ").length <= 4 && lines.some((o) => o !== l && norm(o) === m[2]));
  });
  return { text: kept.join("\n").trim(), lines: kept, echoFound: lastEcho >= 0 };
}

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

/** A reply that was echoed `<tool_call>` text of the prompt itself is never a command: those blocks are cut out of a reply. */
export function withoutEchoedCalls(reply: string, prompt: string): string {
  const blocks = new Set([...prompt.matchAll(/<tool_call>[\s\S]*?<\/tool_call>/g)].map((m) => norm(m[0])));
  if (blocks.size === 0) return reply;
  return reply.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, (m) => (blocks.has(norm(m)) ? "" : m));
}
