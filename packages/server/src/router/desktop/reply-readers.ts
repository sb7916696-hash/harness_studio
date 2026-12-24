/**
 * The two ways of reading a reply back that do not need text in the accessibility tree (human-like last resort, after UI Automation text):
 *  - clipboard copy: invoke the window's own Copy control (no key; background-safe), or, when the window is already in front, select the
 *    document and copy it (Ctrl+A, Ctrl+C, never into an input). The user's clipboard is saved first and put back after (the driver does it).
 *  - OCR: a capture of the window's pixels read by Windows' built-in OCR (Windows.Media.Ocr). No service, nothing leaves the machine.
 * Both give lines of text; the new reply is what was not there before the send (`baseline`), exactly as with UIA text. Generic: no app is named.
 * OCR text is less exact than UIA text (it can drop or misread characters); the result says which way read it.
 */
import type { AltReader } from "./calibrate.js";
import type { DesktopDriver, DesktopWindow, UiaNode, WindowSnapshot } from "./driver.js";
import { extractReply, norm } from "./heuristics.js";

/** "cdp" is the page text read through DevTools; "uia" the accessibility tree. */
export type ReadVia = "uia" | "cdp" | "clipboard" | "ocr" | "vlm";

const linesOf = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter((l) => l !== "");

/** Copy controls of the window (not "Copy code", "Copy link"...): the last one on the screen belongs to the newest reply. */
export function copyButtons(nodes: UiaNode[]): UiaNode[] {
  return nodes
    .filter((n) => (n.type === "Button" || n.type === "MenuItem" || n.type === "SplitButton") && n.enabled && !n.offscreen && /^copy/i.test(n.name.trim()) && !/code|link|url|path|id\b/i.test(n.name))
    .sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
}

/** Whether text arrived as one piece per word (a web view's coloured code does), so its line breaks are not the author's. */
export const fragmented = (lines: string[]): boolean => lines.length >= 40 && lines.filter((l) => l.trim().length <= 12).length > lines.length * 0.4;

/** Whether every character of an answer counts: it holds commands, files or code, whose lines and spacing the screen does not show. */
export const needsExact = (text: string, nodes: UiaNode[]): boolean =>
  /<\/?tool_call>|^\s*File:/m.test(text) || (text.length > 200 && nodes.some((n) => n.type === "Button" && /^copy code\b/i.test(n.name.trim())));

/**
 * The newest reply as the app's own Copy control gives it, with the author's line breaks; null when there is no such control or it
 * gave something else. Controls come in document order, so the newest reply's is the last one, even when scrolled out of sight.
 */
export async function copiedReply(driver: DesktopDriver, win: DesktopWindow, prompt: string, seen: string, waitMs = 0): Promise<string | null> {
  if (driver.copyText === undefined) return null;
  // An app puts the control under a new answer a moment after its last word: until then the last one is another message's.
  for (const until = Date.now() + waitMs; ; ) {
    const text = await pressCopy(driver, win, prompt, seen).catch(() => null);
    if (text !== null || Date.now() >= until) return text;
    await new Promise<void>((r) => setTimeout(r, 700));
  }
}

async function pressCopy(driver: DesktopDriver, win: DesktopWindow, prompt: string, seen: string): Promise<string | null> {
  if (driver.copyText === undefined) return null;
  const snap = await driver.snapshot(win);
  const button = snap.nodes.filter((n) => (n.type === "Button" || n.type === "MenuItem" || n.type === "SplitButton") && n.enabled && /^copy/i.test(n.name.trim()) && !/code|link|url|path|prompt|id\b/i.test(n.name)).pop();
  if (button === undefined) return null;
  const text = (await driver.copyText(win, snap.seq, button.id, { keys: false })).text?.replace(/\r\n?/g, "\n").trim() ?? "";
  const bare = (s: string) => s.replace(/\s+/g, "");
  // Much shorter than what the window shows, or the prompt itself: another control's text.
  return text === "" || bare(text) === bare(prompt) || bare(text).length < bare(seen).length * 0.4 || !sameAnswer(text, seen) ? null : text;
}

/** Whether a copied text is the answer seen in the window, not an earlier one: pieces from all over what was seen stand in it. */
function sameAnswer(copied: string, seen: string): boolean {
  const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const [all, want] = [letters(copied), letters(seen)];
  if (want.length < 40) return all.includes(want) || want.includes(all);
  const pieces = Array.from({ length: 12 }, (_, i) => want.slice(Math.floor(((want.length - 16) * i) / 11)).slice(0, 16));
  return pieces.filter((p) => all.includes(p)).length >= 5;
}

/** The largest Document (the page of a web view): what select-all + copy is aimed at. Never an input. */
export function mainDocument(nodes: UiaNode[]): UiaNode | null {
  const area = (n: UiaNode) => Math.max(0, n.rect[2] - n.rect[0]) * Math.max(0, n.rect[3] - n.rect[1]);
  return nodes.filter((n) => n.type === "Document" && n.enabled && !n.offscreen).sort((a, b) => area(b) - area(a))[0] ?? null;
}

export interface AltReaderOptions {
  /** Select-all + copy needs the window in front: only allowed when the run has already brought it forward. */
  allowKeys: boolean;
  /** Minimum time between two OCR passes (each takes about a second). */
  ocrEveryMs?: number;
  /**
   * The eyes of last resort: a small local vision model that reads a frame of pixels.
   * Only asked when the clipboard and OCR both returned nothing, because it costs seconds.
   */
  vlm?: { describe: () => Promise<string[]>; everyMs?: number };
}

export interface AltReaderState extends AltReader {
  /** Clipboard or OCR returned some text at least once (so the window is readable that way). */
  sawText: boolean;
  /** What each way did, for the record. */
  notes: string[];
  clipboardRestored: boolean;
}

export function makeAltReader(driver: DesktopDriver, win: DesktopWindow, opts: AltReaderOptions): AltReaderState {
  const base = { clipboard: [] as string[], ocr: [] as string[], vlm: [] as string[] };
  let lastOcr = 0;
  let lastVlm = 0;
  const state: AltReaderState = {
    sawText: false,
    notes: [],
    clipboardRestored: true,
    async baseline(snap) {
      const c = await copyLines(snap).catch(() => null);
      if (c !== null) base.clipboard = c;
      if (driver.ocrWindow !== undefined) {
        const o = await driver.ocrWindow(win).catch((e: unknown) => { state.notes.push("ocr unavailable: " + (e as Error).message.slice(0, 120)); return null; });
        if (o !== null) { base.ocr = o.lines; if (o.lines.length > 0) state.sawText = true; }
      }
      // A window with no text in either of those is the one the vision model exists for: take
      // its starting picture now, so a later look can tell the new reply from what was there.
      if (base.clipboard.length === 0 && base.ocr.length === 0 && opts.vlm !== undefined) {
        const lines = await opts.vlm.describe().catch((e: unknown) => { state.notes.push("vision unavailable: " + (e as Error).message.slice(0, 120)); return null; });
        if (lines !== null) {
          base.vlm = lines;
          if (lines.length > 0) state.sawText = true;
          state.notes.push("vision baseline: " + lines.length + " lines");
        }
      }
    },
    async read(snap, prompt) {
      const c = await copyLines(snap).catch(() => null);
      if (c !== null && c.length > 0) {
        const r = extractReply(base.clipboard, c, prompt, new Set());
        if (r.text !== "") return { text: r.text, via: "clipboard" };
      }
      if (driver.ocrWindow !== undefined && Date.now() - lastOcr >= (opts.ocrEveryMs ?? 1200)) {
        lastOcr = Date.now();
        const o = await driver.ocrWindow(win).catch(() => null);
        if (o !== null) {
          if (o.lines.length > 0) state.sawText = true;
          const r = extractReply(base.ocr, o.lines, prompt, new Set());
          if (r.text !== "" && norm(r.text) !== norm(prompt)) return { text: r.text, via: "ocr" };
        }
      }
      // Pixels of last resort, only after the other two came back empty.
      if (opts.vlm !== undefined && Date.now() - lastVlm >= (opts.vlm.everyMs ?? 2_500)) {
        lastVlm = Date.now();
        const lines = await opts.vlm.describe().catch((e: unknown) => { state.notes.push("vision unavailable: " + (e as Error).message.slice(0, 120)); return null; });
        if (lines !== null && lines.length > 0) {
          state.sawText = true;
          const r = extractReply(base.vlm, lines, prompt, new Set());
          if (r.text !== "" && norm(r.text) !== norm(prompt)) return { text: r.text, via: "vlm" };
        }
      }
      return null;
    },
  };

  async function copyLines(snap: WindowSnapshot): Promise<string[] | null> {
    if (driver.copyText === undefined) return null;
    const btn = copyButtons(snap.nodes).pop();
    const target = btn ?? (opts.allowKeys ? mainDocument(snap.nodes) : null);
    if (target === null) return null;
    const r = await driver.copyText(win, snap.seq, target.id, { keys: btn === undefined });
    state.clipboardRestored = state.clipboardRestored && r.clipboardRestored;
    const lines = r.text === null ? [] : linesOf(r.text);
    if (lines.length > 0) state.sawText = true;
    return lines;
  }
  return state;
}
