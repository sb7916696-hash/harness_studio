/**
 * The desktop driver interface: what THE-VEL needs from an operating system's accessibility API to chat with a desktop
 * app. Windows has one driver (uia-driver.ts, UI Automation). macOS (AX) and Linux (AT-SPI) are future drivers behind
 * this same interface (docs/engineering/DESKTOP_AGENTS.md); on those systems `supported()` says so and nothing runs.
 *
 * A driver only reads and types. It never decides what to do: calibrate.ts and desktop-agent.ts do, and they never act on
 * anything found in an app's reply.
 */

export interface DesktopWindow {
  /** The native window handle. */
  hwnd: number;
  pid: number;
  title: string;
  className: string;
  /** left, top, right, bottom in screen pixels. */
  rect: [number, number, number, number];
  visible: boolean;
  exePath: string;
  version: string;
  /**
   * Processes whose foreground window counts as this one for the focus guard. Empty for a window that is hosted by another
   * process (a packaged app's frame): then only this very window passes.
   */
  guardPids?: number[];
}

/** One control from the accessibility tree. */
export interface UiaNode {
  /** Valid only against the snapshot that returned it. */
  id: string;
  /** Text, Edit, Button, Document, Hyperlink… (the UIA control type without its prefix). */
  type: string;
  name: string;
  value?: string;
  automationId: string;
  className: string;
  rect: [number, number, number, number];
  focusable: boolean;
  enabled: boolean;
  offscreen: boolean;
  readOnly?: boolean;
  /** SelectionItem state, when the control has one. */
  selected?: boolean;
  /** Toggle state (On = true), when the control has one. */
  toggled?: boolean;
  /** Expand/collapse state (open = true), when the control has one. */
  expanded?: boolean;
  depth: number;
}

export interface WindowSnapshot {
  seq: number;
  hwnd: number;
  title: string;
  rect: [number, number, number, number];
  /** Password fields are never in here. */
  nodes: UiaNode[];
  /** The tree was cut at the node, depth or character limit. */
  truncated: boolean;
  walked: number;
}

export interface SnapshotLimits {
  maxNodes?: number;
  maxDepth?: number;
  maxChars?: number;
}

export interface ForegroundInfo {
  hwnd: number;
  pid: number;
  exe: string;
}

export interface InsertResult {
  method: "value" | "paste";
  clipboardRestored: boolean;
}

export type InsertMode = "auto" | "value" | "paste";

export type DriverSupport = { ok: true } | { ok: false; reason: string };

/** Errors a driver raises carry a code: GUARD (foreground is not the target), PASSWORD, REFUSED, STALE, NOT_EMPTY, INSERT, STOPPED, TIMEOUT, START… */
export class DesktopDriverError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DesktopDriverError";
  }
}

export interface DesktopDriver {
  supported(): DriverSupport;
  /** The top-level windows of a program (by executable name and/or process ids). */
  listWindows(target: { exe?: string; pids?: number[] }): Promise<DesktopWindow[]>;
  /** The process chain from `pid` up to the root, pid first. */
  ancestors(pid: number): Promise<Array<{ pid: number; exe: string }>>;
  foregroundInfo(): Promise<ForegroundInfo>;
  /** Brings the window to the front; `ok` says whether it is there now. */
  foreground(window: DesktopWindow): Promise<{ ok: boolean; foreground: ForegroundInfo }>;
  snapshot(window: DesktopWindow, limits?: SnapshotLimits): Promise<WindowSnapshot>;
  /** The text in an input control, or null when it has no readable value. */
  readValue(snapshot: number, id: string): Promise<string | null>;
  /** Puts text into an empty input. Throws NOT_EMPTY rather than overwrite what the user wrote. */
  insert(window: DesktopWindow, snapshot: number, id: string, text: string, mode: InsertMode): Promise<InsertResult>;
  clear(snapshot: number, id: string): Promise<boolean>;
  /** A key chord such as ENTER, CTRL+ENTER or CTRL+SHIFT+O, after the focus guard. `focus` first focuses that control. */
  press(window: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void>;
  /** Invokes (or selects, or toggles) a control, never by mouse. Regenerate, delete, upgrade and sign-out like names are refused by the driver itself. */
  invoke(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string>;
  /** Opens a dropdown or menu (ExpandCollapse, else Invoke). Returns the control's name. */
  expand(window: DesktopWindow, snapshot: number, id: string): Promise<string>;
  /** Cancels whatever is running and releases everything (the stop control). The driver starts again on the next call. */
  abort(): void;
  close(): void;
}
