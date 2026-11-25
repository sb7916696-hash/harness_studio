/**
 * The ease ranking for desktop apps in one object: Electron DevTools Protocol first, Windows UI Automation as the fallback.
 *
 * `listWindows` asks the DevTools driver first; when the program has a debuggable page those windows are the app's windows (rank 2),
 * otherwise the UI-Automation windows are (rank 1). Every later call is routed by the window handle or snapshot number alone (the
 * DevTools driver uses a range no real window handle or UI-Automation snapshot uses), so DesktopManager, calibrate.ts and
 * desktop-control.ts work unchanged over either. `wayOf(window)` says which one a window came from, for the record of the choice.
 */
import { CDP_HWND_BASE, isCdpSeq, isCdpWindow, type CdpDriver } from "./cdp-driver.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type DriverSupport, type ForegroundInfo, type InsertMode, type InsertResult, type SnapshotLimits, type WindowSnapshot } from "./driver.js";

export type DesktopWay = "electron-cdp" | "uia";

export class HybridDesktopDriver implements DesktopDriver {
  constructor(readonly uia: DesktopDriver, readonly cdp: CdpDriver) {}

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

  async listWindows(target: { exe?: string; pids?: number[] }): Promise<DesktopWindow[]> {
    if (this.cdp.supported().ok) {
      const viaCdp = await this.cdp.listWindows(target).catch(() => [] as DesktopWindow[]);
      if (viaCdp.some((w) => w.visible)) return viaCdp;
    }
    return this.uia.supported().ok ? this.uia.listWindows(target) : [];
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

  expand(window: DesktopWindow, snapshot: number, id: string): Promise<string> {
    return this.forWindow(window).expand(window, snapshot, id);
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
