/**
 * The universal LAST RESORT: operate an app the way a person does (find its message box, put the prompt in, send it, wait for the reply
 * to settle, read the new text back) when no CLI or protocol way (ACP, API, headless, PTY, CDP) works. Generic: nothing here names an app.
 *
 * It is a thin, honest layer over `converse` (calibrate.ts), which already finds the input, inserts (UIA value pattern, else clipboard paste
 * with the clipboard saved and restored), sends, and reads only text that is new compared with the window before the send.
 *
 * Two modes, recorded and never overstated:
 *  - "background": no key was pressed and the foreground window never changed. The prompt went in through the UIA value pattern and the
 *    send control was invoked through the UIA invoke pattern (no focus is needed for either).
 *  - "brief-foreground": the window had to be brought forward (paste, Enter, Ctrl+Enter need the foreground on Windows). The previous
 *    foreground window is restored afterwards, best effort; `foregroundRestored` says whether it was.
 * "background" is claimed only when the foreground window is the same before and after the whole run.
 *
 * Reading the reply back has three ways, tried in this order: UIA text (new text in the accessibility tree), a clipboard copy (the window's own
 * Copy control, or select-all + copy once the window is in front; the user's clipboard is restored) and OCR of a capture of the window
 * (Windows.Media.Ocr, local). A window whose tree is empty is first asked for its tree (WM_GETOBJECT, what a screen reader does). The way
 * that read the reply is recorded in `readVia`. "unreadable" is only reported when all three fail.
 * A message box that already holds text is refused without bringing the window forward.
 * Distinct failure causes: no-input-found, send-not-confirmed, no-reply, unreadable (+ refused, stopped, foreground-failed, error).
 * Guards stay with the caller (`assertDrivable`: terminals, browsers, the app that hosts Harness-Studio are refused). Nothing here ever closes
 * a window, and nothing here kills a process.
 */
import { converse, DesktopRunError, type ConverseOptions, type Stage } from "./calibrate.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type ForegroundInfo } from "./driver.js";
import { norm } from "./heuristics.js";
import { isCdpWindow } from "./cdp-driver.js";
import { makeAltReader, type ReadVia } from "./reply-readers.js";
import { mirageEyes } from "./vlm-eyes.js";

export type HumanLikeMode = "background" | "brief-foreground";
export type HumanLikeFailure = "no-input-found" | "send-not-confirmed" | "no-reply" | "unreadable" | "refused" | "stopped" | "foreground-failed" | "limit-reached" | "error";

export interface HumanLikeResult {
  ok: boolean;
  reply: string;
  /** How the run really went; null when nothing was typed at all. */
  mode: HumanLikeMode | null;
  failure?: HumanLikeFailure;
  detail: string;
  stages: Stage[];
  clipboardRestored: boolean;
  /** brief-foreground only: whether the window that was in front before is in front again. null: not applicable. */
  foregroundRestored: boolean | null;
  /** The reply was found as text that was NOT in the window before the send, and it is not just the prompt echoed. */
  verifiedNew: boolean;
  /** Which way read the reply (null on failure): UIA text, clipboard copy or OCR (OCR text can have misread characters). */
  readVia: ReadVia | null;
  ms: number;
}

export interface HumanLikeOptions extends Pick<ConverseOptions, "signal" | "timing" | "profile" | "newChatShortcut"> {
  /** Throws (DesktopRunError REFUSED) when this window must not be driven. */
  assertDrivable?: (win: DesktopWindow) => Promise<void>;
  /** Try the no-focus way first (default true). */
  preferBackground?: boolean;
  /** The window comes to the front invisibly and only until the message is out: the user's screen is never covered. */
  unseen?: boolean;
}

const FAILURE_OF: Record<string, HumanLikeFailure> = {
  NO_INPUT: "no-input-found",
  NO_SEND: "send-not-confirmed",
  NO_REPLY: "no-reply",
  LIMIT: "limit-reached",
  NOT_INSPECTABLE: "unreadable",
  UNREADABLE: "unreadable",
  REFUSED: "refused",
  NOT_EMPTY: "refused",
  NOT_ALLOWED: "refused",
  STOPPED: "stopped",
  FOREGROUND: "foreground-failed",
  GUARD: "foreground-failed",
};

export const failureOf = (code: string): HumanLikeFailure => FAILURE_OF[code] ?? "error";

/** Puts the window that was in front back in front (best effort; never forces a window that has gone). */
export async function restoreForeground(driver: DesktopDriver, prev: ForegroundInfo | null, target: DesktopWindow): Promise<boolean | null> {
  if (prev === null || prev.hwnd === 0) return null;
  if (prev.hwnd === target.hwnd) return null;
  try {
    const now = await driver.foregroundInfo();
    if (now.hwnd === prev.hwnd) return true;
    const w = (await driver.listWindows({ pids: [prev.pid] })).find((x) => x.hwnd === prev.hwnd && x.visible);
    if (w === undefined) return false;
    const r = await driver.foreground(w);
    return r.ok;
  } catch {
    return false;
  }
}

const sameForeground = (a: ForegroundInfo | null, b: ForegroundInfo | null): boolean => a !== null && b !== null && a.hwnd === b.hwnd;

/** One message in, one verified new reply out, the way a person would do it. */
export async function humanLikeAsk(driver: DesktopDriver, win: DesktopWindow, prompt: string, opts: HumanLikeOptions = {}): Promise<HumanLikeResult> {
  const t0 = Date.now();
  const stages: Stage[] = [];
  const done = (r: Omit<HumanLikeResult, "stages" | "ms">): HumanLikeResult => ({ ...r, stages, ms: Date.now() - t0 });
  const fail = (code: string, detail: string, mode: HumanLikeMode | null, extra: Partial<HumanLikeResult> = {}): HumanLikeResult =>
    done({ ok: false, reply: "", mode, failure: failureOf(code), detail, clipboardRestored: true, foregroundRestored: null, verifiedNew: false, readVia: null, ...extra });
  const support = driver.supported();
  if (!support.ok) return fail("ERROR", support.reason, null);
  try {
    await opts.assertDrivable?.(win);
  } catch (e) {
    return fail(e instanceof DesktopRunError ? e.code : "REFUSED", (e as Error).message, null);
  }
  let before: ForegroundInfo | null = null;
  try {
    before = await driver.foregroundInfo();
  } catch {
    before = null;
  }
  const base: ConverseOptions = { ...(opts.signal !== undefined ? { signal: opts.signal } : {}), ...(opts.timing !== undefined ? { timing: opts.timing } : {}), ...(opts.profile !== undefined ? { profile: opts.profile } : {}), onStage: (s) => stages.push(s) };
  const verified = (reply: string): boolean => reply.trim() !== "" && norm(reply) !== norm(prompt);
  /** Some toolkits bring their window forward on a "background" value set or invoke (WPF does): that is noticed, so it is undone and reported. */
  const tookForeground = async (): Promise<boolean> => {
    if (before === null || before.hwnd === win.hwnd) return false;
    try {
      return (await driver.foregroundInfo()).hwnd === win.hwnd;
    } catch {
      return false;
    }
  };
  const finish = async (reply: string, asked: boolean, clipboardRestored: boolean, readVia: ReadVia): Promise<HumanLikeResult> => {
    const foregrounded = asked || (await tookForeground());
    const foregroundRestored = foregrounded ? await restoreForeground(driver, before, win) : null;
    let after: ForegroundInfo | null = null;
    try {
      after = await driver.foregroundInfo();
    } catch { /* unknown */ }
    // Honest: "background" only when the foreground window never changed and nothing needed it.
    const mode: HumanLikeMode = !foregrounded && (before === null || sameForeground(before, after)) ? "background" : "brief-foreground";
    if (!verified(reply)) return fail("NO_REPLY", "the window showed no new text after the prompt (only the prompt itself, or nothing)", mode, { clipboardRestored, foregroundRestored });
    // A DevTools window is read from its DOM and clicked there: never report that as UI Automation.
    if (readVia === "uia" && isCdpWindow(win)) readVia = "cdp";
    const via = readVia === "uia" || readVia === "cdp" ? "" : "; reply read by " + (readVia === "clipboard" ? "clipboard copy" : readVia === "vlm" ? "a small local vision model (text may be approximate)" : "OCR (text may have misread characters)");
    return done({ ok: true, reply, mode, readVia, detail: (mode === "background" ? "no key pressed, foreground unchanged (" + (isCdpWindow(win) ? "DevTools value + click" : "UIA value + invoke") + ")" : "window brought forward briefly" + (foregroundRestored === true ? ", previous window restored" : foregroundRestored === false ? ", previous window NOT restored" : "")) + via, clipboardRestored, foregroundRestored, verifiedNew: true });
  };

  /** One attempt's readers: asking the window for its tree, clipboard copy and OCR. Keys (select-all + copy) only once the window is in front. */
  const readers = (allowKeys: boolean) => {
    // The local vision model is the eyes of last resort: only asked when the tree,
    // the clipboard and OCR all came back empty, and only if an interpreter with
    // cactus-compute exists (a missing one is not an error, it just cannot look).
    const eyes = driver.captureWindow !== undefined ? mirageEyes() : null;
    const vlm = eyes === null ? undefined : { describe: async () => (await eyes.describeWindow(driver, win)).lines };
    const alt = driver.copyText !== undefined || driver.ocrWindow !== undefined || vlm !== undefined ? makeAltReader(driver, win, { allowKeys, ...(vlm !== undefined ? { vlm } : {}) }) : null;
    const wakeUp = driver.wakeAccessibility !== undefined ? () => driver.wakeAccessibility!(win) : undefined;
    return { alt, opts: { ...(alt !== null ? { altReader: alt } : {}), ...(wakeUp !== undefined ? { wake: wakeUp } : {}) } as Pick<ConverseOptions, "altReader" | "wake"> };
  };
  const modeNow = async (foregrounded: boolean): Promise<HumanLikeMode> => {
    let after: ForegroundInfo | null = null;
    try {
      after = await driver.foregroundInfo();
    } catch { /* unknown */ }
    return !foregrounded && (before === null || sameForeground(before, after)) ? "background" : "brief-foreground";
  };

  /** An empty tree after the wake-up: say whether OCR sees anything, so "unreadable" is never a guess. */
  const withOcrNote = async (code: string, message: string): Promise<string> => {
    if (code !== "NOT_INSPECTABLE" || isCdpWindow(win)) return message;
    if (driver.ocrWindow !== undefined) {
      try {
        const o = await driver.ocrWindow(win);
        if (o.lines.length > 0) return message + " Asked the window for its accessibility tree first; OCR reads " + o.lines.length + " lines of text, but without a message box in the tree nothing can be typed safely.";
        // Pixels are left: the local vision model is the only other pair of eyes.
        if (driver.captureWindow !== undefined) {
          const seen = await mirageEyes().describeWindow(driver, win, ["text"]).catch(() => null);
          if (seen !== null && seen.lines.length > 0) {
            return message + " Asked the window for its accessibility tree first; OCR reads no text, and the local vision model sees " + JSON.stringify(seen.lines.slice(0, 3).join(" / ").slice(0, 160)) + (seen.lines.length > 3 ? " (and more)" : "") + ", but without a message box in the tree nothing can be typed safely.";
          }
        }
        return message + " Asked the window for its accessibility tree first; OCR reads no text either.";
      } catch (e) {
        return message + " Asked the window for its accessibility tree first; OCR is unavailable (" + (e as Error).message.slice(0, 100) + ").";
      }
    }
    return message;
  };

  let backgroundNote = "";
  if (opts.preferBackground !== false) {
    try {
      const rd = readers(false);
      const r = await converse(driver, win, prompt, { ...base, background: true, ...rd.opts });
      return await finish(r.reply, false, r.clipboardRestored && (rd.alt?.clipboardRestored ?? true), r.readVia);
    } catch (e) {
      const code = e instanceof DesktopRunError ? e.code : e instanceof DesktopDriverError ? e.code : "ERROR";
      // Nothing to find, nothing readable, text already in the box, or the user stopped it: bringing the window forward would not change that.
      if (code === "NOT_EMPTY" || code === "NO_INPUT" || code === "NOT_INSPECTABLE" || code === "STOPPED" || code === "REFUSED" || code === "NOT_ALLOWED") return fail(code, await withOcrNote(code, (e as Error).message), null);
      // The prompt WAS sent: a second try in the foreground would send it twice.
      if (code === "NO_REPLY" || code === "UNREADABLE" || code === "LIMIT") {
        const took = await tookForeground();
        const mode = await modeNow(took);
        return fail(code, (e as Error).message, mode, { foregroundRestored: took ? await restoreForeground(driver, before, win) : null });
      }
      backgroundNote = "background try failed (" + code + ": " + (e as Error).message.slice(0, 100) + "); ";
    }
  }
  const unseen = opts.unseen === true && driver.holdUnseen !== undefined && before?.hwnd !== win.hwnd && (await driver.holdUnseen(win).catch(() => ({ ok: false }))).ok;
  let handedBack = false;
  /** The message is out (or could not be sent): the user's window has the focus again at once, while the answer is read from behind. */
  const handBack = async (): Promise<void> => {
    if (!unseen || handedBack) return;
    handedBack = true;
    await driver.letBack?.(win, before?.hwnd).catch(() => undefined);
  };
  try {
    const rd = readers(!unseen);
    const r = await converse(driver, win, prompt, { ...base, ...rd.opts, onSent: handBack }).finally(handBack);
    const res = await finish(r.reply, true, r.clipboardRestored && (rd.alt?.clipboardRestored ?? true), r.readVia);
    return backgroundNote === "" ? res : { ...res, detail: backgroundNote + res.detail };
  } catch (e) {
    const code = e instanceof DesktopRunError ? e.code : e instanceof DesktopDriverError ? e.code : "ERROR";
    const foregroundRestored = await restoreForeground(driver, before, win);
    return fail(code, backgroundNote + (await withOcrNote(code, (e as Error).message)), "brief-foreground", { foregroundRestored });
  }
}
