/**
 * The ease ranking for desktop apps in one object: Electron DevTools Protocol first, Windows UI Automation as the fallback.
 *
 * `listWindows` asks the DevTools driver first; when the program has a debuggable page those windows are the app's windows (rank 2),
 * otherwise the UI-Automation windows are (rank 1). Per app, the connector plan's ordered ways (`planDesktop`, via `useOrder`) decide which
 * of the two is asked first, and a way the plan does not list is asked last (so a window is never lost, only not probed first). Every later call is routed by the window handle or snapshot number alone (the
 * DevTools driver uses a range no real window handle or UI-Automation snapshot uses), so DesktopManager, calibrate.ts and
 * desktop-control.ts work unchanged over either. `wayOf(window)` says which one a window came from, for the record of the choice.
 */
import { ownWindows } from "../../same-name.js";
import { CDP_HWND_BASE, isCdpSeq, isCdpWindow, LOADING_PAGE, type CdpDriver } from "./cdp-driver.js";
import { checkAccessibilityWake, type WakeCheck } from "./a11y-wake.js";
import { DesktopDriverError, type CopyResult, type DesktopDriver, type OcrResult, type WindowCapture, type DesktopWindow, type DriverSupport, type ForegroundInfo, type InsertMode, type InsertResult, type SnapshotLimits, type WindowSnapshot } from "./driver.js";

export type DesktopWay = "electron-cdp" | "uia";

/** The key an app's order is stored under: its executable's file name, lower case. */
export const orderKey = (exeOrPath: string): string => exeOrPath.replace(/^.*[\\/]/, "").toLowerCase();

const DEFAULT_ORDER: readonly DesktopWay[] = ["electron-cdp", "uia"];

export class HybridDesktopDriver implements DesktopDriver {
  private readonly orders = new Map<string, DesktopWay[]>();
  private readonly chosen = new Map<string, { way: DesktopWay; order: DesktopWay[]; at: number }>();

  /** Programs whose plan was already asked for (or is being asked for): the plan is computed once, at first use. */
  private readonly planned = new Map<string, Promise<void>>();
  private planner: ((exe: string) => Promise<{ ways: Array<{ mechanism: string }> } | null>) | null = null;

  constructor(readonly uia: DesktopDriver, readonly cdp: CdpDriver) {}

  /** Sets the order of ways to ask for an app (from the plan; ways are deduplicated, unknown ways ignored). An empty list clears it. */
  useOrder(exe: string, ways: readonly DesktopWay[]): void {
    const clean = ways.filter((w, i) => (w === "electron-cdp" || w === "uia") && ways.indexOf(w) === i);
    if (clean.length === 0) this.orders.delete(orderKey(exe));
    else this.orders.set(orderKey(exe), clean);
  }

  /** Same, from a connector plan (`planDesktop`): its ways in the plan's own order. */
  useOrderFromPlan(exe: string, plan: { ways: Array<{ mechanism: string }> }): DesktopWay[] {
    const order: DesktopWay[] = [];
    for (const w of plan.ways) {
      const way: DesktopWay | null = w.mechanism === "electron-cdp" || w.mechanism === "webview2-cdp" || w.mechanism === "browser-cdp" ? "electron-cdp" : w.mechanism === "uia" ? "uia" : null;
      if (way !== null && !order.includes(way)) order.push(way);
    }
    this.useOrder(exe, order);
    return order;
  }

  /**
   * Sets how a plan is computed for a program that has none yet (e.g. a program that is already running and is never relaunched, so the
   * launcher never computed one). It is asked once per program at its first `listWindows`, the result is cached as that program's order, and a
   * failure or a null answer keeps the default order (and is not retried). The planner must not call back into this driver's window listing.
   */
  usePlanner(fn: ((exe: string) => Promise<{ ways: Array<{ mechanism: string }> } | null>) | null): void {
    this.planner = fn;
  }

  private async ensurePlan(exe: string | undefined): Promise<void> {
    if (exe === undefined || this.planner === null) return;
    const key = orderKey(exe);
    if (this.orders.has(key)) return;
    let p = this.planned.get(key);
    if (p === undefined) {
      const planner = this.planner;
      p = planner(exe).then((plan) => { if (plan !== null && !this.orders.has(key)) this.useOrderFromPlan(exe, plan); }, () => undefined);
      this.planned.set(key, p);
    }
    await p;
  }

  /** The order that applies to a program: its plan's, else CDP then UIA. A way missing from the plan comes last. */
  orderFor(target: { exe?: string }): DesktopWay[] {
    const planned = target.exe !== undefined ? this.orders.get(orderKey(target.exe)) : undefined;
    if (planned === undefined) return [...DEFAULT_ORDER];
    return [...planned, ...DEFAULT_ORDER.filter((w) => !planned.includes(w))];
  }

  /** Which way last produced windows for a program, and the order that was asked (for the record of the choice). */
  lastChoice(exe: string): { way: DesktopWay; order: DesktopWay[]; at: number } | null {
    return this.chosen.get(orderKey(exe)) ?? null;
  }

  /** Which way a window was found by. */
  wayOf(window: { hwnd: number }): DesktopWay {
    return isCdpWindow(window) ? "electron-cdp" : "uia";
  }

  supported(): DriverSupport {
    const u = this.uia.supported();
    return u.ok ? u : this.cdp.supported();
  }

  /** The program has a debuggable page right now (without listing UI-Automation windows). */
  attachable(target: { exe?: string; pids?: number[] }): Promise<boolean> {
    return this.cdp.attachable(target);
  }

  listAll(): Promise<DesktopWindow[]> {
    return this.uia.listAll?.() ?? Promise.resolve([]);
  }

  scroll(window: DesktopWindow, snapshot: number, id: string | undefined, direction: "up" | "down"): Promise<boolean> {
    return this.forWindow(window).scroll?.(window, snapshot, id, direction) ?? Promise.resolve(false);
  }

  async listWindows(target: { exe?: string; pids?: number[]; path?: string }): Promise<DesktopWindow[]> {
    await this.ensurePlan(target.exe);
    const order = this.orderFor(target);
    let fallback: DesktopWindow[] = [];
    for (const way of order) {
      let found: DesktopWindow[] = [];
      if (way === "electron-cdp") {
        if (this.cdp.supported().ok) found = ownWindows(await this.cdp.listWindows(target).catch(() => [] as DesktopWindow[]), target.path);
        // Its port answers but only its loading picture is there: it has no window to work with yet.
        if (found.length > 0 && found.every((w) => w.className === LOADING_PAGE)) return [];
      } else if (this.uia.supported().ok) {
        found = ownWindows(await this.uia.listWindows(target).catch(() => [] as DesktopWindow[]), target.path);
      }
      if (found.some((w) => w.visible)) {
        if (target.exe !== undefined) this.chosen.set(orderKey(target.exe), { way, order, at: Date.now() });
        return found;
      }
      if (fallback.length === 0) fallback = found;
    }
    return fallback;
  }

  private forWindow(w: { hwnd: number }): DesktopDriver {
    return isCdpWindow(w) ? this.cdp : this.uia;
  }

  private forSeq(seq: number): DesktopDriver {
    return isCdpSeq(seq) ? this.cdp : this.uia;
  }

  ancestors(pid: number): Promise<Array<{ pid: number; exe: string }>> {
    return this.uia.supported().ok ? this.uia.ancestors(pid) : this.cdp.ancestors(pid);
  }

  foregroundInfo(): Promise<ForegroundInfo> {
    return this.uia.supported().ok ? this.uia.foregroundInfo() : this.cdp.foregroundInfo();
  }

  foreground(window: DesktopWindow): Promise<{ ok: boolean; foreground: ForegroundInfo }> {
    return this.forWindow(window).foreground(window);
  }

  snapshot(window: DesktopWindow, limits?: SnapshotLimits): Promise<WindowSnapshot> {
    return this.forWindow(window).snapshot(window, limits);
  }

  readValue(snapshot: number, id: string): Promise<string | null> {
    return this.forSeq(snapshot).readValue(snapshot, id);
  }

  insert(window: DesktopWindow, snapshot: number, id: string, text: string, mode: InsertMode): Promise<InsertResult> {
    return this.forWindow(window).insert(window, snapshot, id, text, mode);
  }

  async nudge(window: DesktopWindow, snapshot: number, id: string): Promise<boolean> {
    return (await this.forSeq(snapshot).nudge?.(window, snapshot, id)) ?? false;
  }

  clear(snapshot: number, id: string): Promise<boolean> {
    return this.forSeq(snapshot).clear(snapshot, id);
  }

  press(window: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void> {
    if (focus !== undefined && isCdpSeq(focus.snapshot) !== isCdpWindow(window)) return Promise.reject(new DesktopDriverError("STALE", "a control of another window was given"));
    return this.forWindow(window).press(window, keys, focus);
  }

  invoke(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return this.forWindow(window).invoke(window, snapshot, id, opts);
  }

  collapse(window: DesktopWindow, snapshot: number, id: string): Promise<boolean> {
    return this.forWindow(window).collapse?.(window, snapshot, id) ?? Promise.resolve(false);
  }

  expand(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return this.forWindow(window).expand(window, snapshot, id, opts);
  }

  // Reading helpers (human-like last resort): only a UI-Automation window has pixels, a clipboard-copyable control or an accessibility tree to wake.
  private noReader(): Promise<never> {
    return Promise.reject(new DesktopDriverError("UNSUPPORTED", "this window is read through DevTools (its DOM is already text); the screen readers do not apply"));
  }

  /** The safe accessibility wake-up check (a11y-wake.ts): only for Chromium-class UI-Automation windows; changes no setting, relaunches nothing. */
  wakeCheck(window: DesktopWindow): Promise<WakeCheck> {
    return checkAccessibilityWake(this.uia, window);
  }

  /** A folder box is a Windows dialog whichever way the app itself is driven. */
  startedPrograms(pid: number): Promise<{ taken: boolean; programs: Array<{ pid: number; name: string }> }> {
    return this.uia.startedPrograms?.(pid) ?? Promise.resolve({ taken: false, programs: [] });
  }

  chooseFolder(window: DesktopWindow, folder: string): Promise<{ chosen: boolean; title?: string }> {
    return this.uia.chooseFolder?.(window, folder) ?? Promise.resolve({ chosen: false });
  }

  hideWindows(pids: number[], restore?: number, opts?: { behind?: boolean }): Promise<{ hidden: number }> {
    return this.uia.hideWindows?.(pids, restore, opts) ?? Promise.resolve({ hidden: 0 });
  }

  veilWindows(pids: number[], restore: number | undefined, ms: number): Promise<{ hidden: number }> {
    return this.uia.veilWindows?.(pids, restore, ms) ?? Promise.resolve({ hidden: 0 });
  }

  stayBehind(window: DesktopWindow, user: number, ms: number): Promise<{ returned: number }> {
    return isCdpWindow(window) ? Promise.resolve({ returned: 0 }) : this.uia.stayBehind?.(window, user, ms) ?? Promise.resolve({ returned: 0 });
  }

  lift(window: DesktopWindow, user: number): Promise<{ ok: boolean }> {
    return isCdpWindow(window) ? Promise.resolve({ ok: false }) : this.uia.lift?.(window, user) ?? Promise.resolve({ ok: false });
  }

  lower(window: DesktopWindow): Promise<{ ok: boolean }> {
    return isCdpWindow(window) ? Promise.resolve({ ok: false }) : this.uia.lower?.(window) ?? Promise.resolve({ ok: false });
  }

  holdUnseen(window: DesktopWindow): Promise<{ ok: boolean }> {
    return isCdpWindow(window) ? Promise.resolve({ ok: false }) : this.uia.holdUnseen?.(window) ?? Promise.resolve({ ok: false });
  }

  letBack(window: DesktopWindow, restore?: number): Promise<{ ok: boolean }> {
    return isCdpWindow(window) ? Promise.resolve({ ok: false }) : this.uia.letBack?.(window, restore) ?? Promise.resolve({ ok: false });
  }

  wakeAccessibility(window: DesktopWindow): Promise<{ asked: number }> {
    return isCdpWindow(window) || this.uia.wakeAccessibility === undefined ? this.noReader() : this.uia.wakeAccessibility(window);
  }

  copyText(window: DesktopWindow, snapshot: number, id: string, opts: { keys: boolean }): Promise<CopyResult> {
    return isCdpWindow(window) || this.uia.copyText === undefined ? this.noReader() : this.uia.copyText(window, snapshot, id, opts);
  }

  ocrWindow(window: DesktopWindow): Promise<OcrResult> {
    return isCdpWindow(window) || this.uia.ocrWindow === undefined ? this.noReader() : this.uia.ocrWindow(window);
  }

  captureWindow(window: DesktopWindow): Promise<WindowCapture> {
    // Pixels are pixels: a DevTools window is captured the same way as any other.
    return this.uia.captureWindow === undefined ? Promise.reject(new DesktopDriverError("UNSUPPORTED", "this driver cannot capture pixels")) : this.uia.captureWindow(window);
  }

  clickPoint(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string> {
    return this.forWindow(window).clickPoint?.(window, snapshot, id, opts) ?? Promise.reject(new DesktopDriverError("UNSUPPORTED", "this window cannot be clicked by point"));
  }

  clickAt(window: DesktopWindow, point: [number, number]): Promise<void> {
    return this.forWindow(window).clickAt?.(window, point) ?? Promise.reject(new DesktopDriverError("UNSUPPORTED", "this window cannot be clicked by point"));
  }

  abort(): void {
    this.cdp.abort();
    this.uia.abort();
  }

  close(): void {
    this.cdp.close();
    this.uia.close();
  }
}

void CDP_HWND_BASE;
