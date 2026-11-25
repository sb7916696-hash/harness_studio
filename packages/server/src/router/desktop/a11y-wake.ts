/**
 * A safe, generic accessibility-tree wake-up check for Chromium-based windows (Chrome, Edge, Electron, CEF, WebView2 hosts).
 *
 * Chromium builds its UI Automation tree only after some assistive tool asks for it. This check asks the way a screen reader does
 * (`driver.wakeAccessibility`: a window-level request, per window, nothing persisted) and then looks again. It NEVER relaunches the
 * program, adds `--force-renderer-accessibility`, changes a registry value, a system setting or an app setting, and never types or clicks.
 * Windows that are not Chromium-class, or that the driver reads through DevTools (the DOM is already text), are reported as not applicable.
 */
import type { DesktopDriver, DesktopWindow } from "./driver.js";
import { isCdpWindow } from "./cdp-driver.js";

/** Chromium's top-level window class (Chrome_WidgetWin_0, _1 ...). */
export const CHROMIUM_CLASS = /^Chrome_WidgetWin_\d+$/;
/** A tree with fewer nodes than this is treated as "not built yet" (a bare Chromium frame has the title bar and a few panes). */
export const SPARSE_NODES = 12;

export interface WakeCheck {
  applicable: boolean;
  /** Node counts before and after the wake-up request; null when no snapshot was taken. */
  before: number | null;
  after: number | null;
  asked: number;
  /** The tree was sparse and became richer after the request. */
  woke: boolean;
  note: string;
}

export interface WakeOptions {
  sleep?: (ms: number) => Promise<void>;
  /** How many times to look again after the request (default 3, 500 ms apart). */
  looks?: number;
}

const na = (note: string): WakeCheck => ({ applicable: false, before: null, after: null, asked: 0, woke: false, note });

export async function checkAccessibilityWake(driver: DesktopDriver, win: DesktopWindow, opts: WakeOptions = {}): Promise<WakeCheck> {
  if (isCdpWindow(win)) return na("read through DevTools: the DOM is already text, no accessibility tree is needed");
  if (!CHROMIUM_CLASS.test(win.className)) return na("not a Chromium-class window (" + win.className + "): nothing to wake");
  if (driver.wakeAccessibility === undefined) return na("this driver cannot ask a window for its accessibility tree");
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const before = (await driver.snapshot(win, { maxNodes: 400, maxDepth: 12 })).nodes.length;
  if (before >= SPARSE_NODES) return { applicable: true, before, after: before, asked: 0, woke: false, note: "the tree was already built (" + before + " nodes); nothing was asked" };
  const { asked } = await driver.wakeAccessibility(win);
  let after = before;
  for (let i = 0; i < (opts.looks ?? 3); i++) {
    await sleep(500);
    after = (await driver.snapshot(win, { maxNodes: 400, maxDepth: 12 })).nodes.length;
    if (after >= SPARSE_NODES) break;
  }
  const woke = after > before && after >= SPARSE_NODES;
  return { applicable: true, before, after, asked, woke, note: woke ? "the window built its tree after being asked (" + before + " -> " + after + " nodes); no setting was changed" : "still " + after + " nodes after asking: the window keeps its tree empty (or draws its own interface); nothing was relaunched or changed" };
}
