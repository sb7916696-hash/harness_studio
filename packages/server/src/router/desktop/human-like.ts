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
 * Distinct failure causes: no-input-found, send-not-confirmed, no-reply, unreadable (+ refused, stopped, foreground-failed, error).
 * Guards stay with the caller (`assertDrivable`: terminals, browsers, the app that hosts THE-VEL are refused). Nothing here ever closes
 * a window, and nothing here kills a process.
 */
import { converse, DesktopRunError, type ConverseOptions, type Stage } from "./calibrate.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type ForegroundInfo } from "./driver.js";
import { norm } from "./heuristics.js";

export type HumanLikeMode = "background" | "brief-foreground";
export type HumanLikeFailure = "no-input-found" | "send-not-confirmed" | "no-reply" | "unreadable" | "refused" | "stopped" | "foreground-failed" | "error";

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
  ms: number;
}

export interface HumanLikeOptions extends Pick<ConverseOptions, "signal" | "timing" | "profile" | "newChatShortcut"> {
  /** Throws (DesktopRunError REFUSED) when this window must not be driven. */
  assertDrivable?: (win: DesktopWindow) => Promise<void>;
  /** Try the no-focus way first (default true). */
  preferBackground?: boolean;
}

const FAILURE_OF: Record<string, HumanLikeFailure> = {
  NO_INPUT: "no-input-found",
  NO_SEND: "send-not-confirmed",
  NO_REPLY: "no-reply",
  NOT_INSPECTABLE: "unreadable",
  REFUSED: "refused",
  NOT_ALLOWED: "refused",
  STOPPED: "stopped",
  FOREGROUND: "foreground-failed",
  GUARD: "foreground-failed",
};

export const failureOf = (code: string): HumanLikeFailure => FAILURE_OF[code] ?? "error";

/** Puts the window that was in front back in front (best effort; never forces a window that has gone). */
async function restoreForeground(driver: DesktopDriver, prev: ForegroundInfo | null, target: DesktopWindow): Promise<boolean | null> {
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
    done({ ok: false, reply: "", mode, failure: failureOf(code), detail, clipboardRestored: true, foregroundRestored: null, verifiedNew: false, ...extra });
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
  const finish = async (reply: string, foregrounded: boolean, clipboardRestored: boolean): Promise<HumanLikeResult> => {
    const foregroundRestored = foregrounded ? await restoreForeground(driver, before, win) : null;
    let after: ForegroundInfo | null = null;
    try {
      after = await driver.foregroundInfo();
    } catch { /* unknown */ }
    // Honest: "background" only when the foreground window never changed and nothing needed it.
    const mode: HumanLikeMode = !foregrounded && (before === null || sameForeground(before, after)) ? "background" : "brief-foreground";
    if (!verified(reply)) return fail("NO_REPLY", "the window showed no new text after the prompt (only the prompt itself, or nothing)", mode, { clipboardRestored, foregroundRestored });
    return done({ ok: true, reply, mode, detail: mode === "background" ? "no key pressed, foreground unchanged (UIA value + invoke)" : "window brought forward briefly" + (foregroundRestored === true ? ", previous window restored" : foregroundRestored === false ? ", previous window NOT restored" : ""), clipboardRestored, foregroundRestored, verifiedNew: true });
  };

  let backgroundNote = "";
  if (opts.preferBackground !== false) {
    try {
      const r = await converse(driver, win, prompt, { ...base, background: true });
      return await finish(r.reply, false, r.clipboardRestored);
    } catch (e) {
      const code = e instanceof DesktopRunError ? e.code : e instanceof DesktopDriverError ? e.code : "ERROR";
      // Nothing to find, nothing readable, or the user stopped it: bringing the window forward would not change that.
      if (code === "NO_INPUT" || code === "NOT_INSPECTABLE" || code === "STOPPED" || code === "REFUSED" || code === "NOT_ALLOWED") return fail(code, (e as Error).message, null);
      backgroundNote = "background try failed (" + code + ": " + (e as Error).message.slice(0, 100) + "); ";
    }
  }
  try {
    const r = await converse(driver, win, prompt, base);
    const res = await finish(r.reply, true, r.clipboardRestored);
    return backgroundNote === "" ? res : { ...res, detail: backgroundNote + res.detail };
  } catch (e) {
    const code = e instanceof DesktopRunError ? e.code : e instanceof DesktopDriverError ? e.code : "ERROR";
    const foregroundRestored = await restoreForeground(driver, before, win);
    return fail(code, backgroundNote + (e as Error).message, "brief-foreground", { foregroundRestored });
  }
}
