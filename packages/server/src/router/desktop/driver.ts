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
  /** The text is a code block (its lines and spacing are exact). Only the DevTools transport can tell. */
  code?: boolean;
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
  /** A visible password field was seen (and left out of `nodes`): DesktopManager refuses to drive such a window. */
  passwordField?: boolean;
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

/** A reply read back by copying it (the Copy control, or select-all + copy of the window's document). The user's clipboard is put back. */
export interface CopyResult {
  text: string | null;
  clipboardRestored: boolean;
  /** "button" (Invoke on a Copy control: no key) or "keys" (focus + Ctrl+A, Ctrl+C: needs the foreground). */
  how: "button" | "keys";
}

/** The text a screen capture of the window shows, read by the operating system's own OCR (no service, nothing leaves the machine). */
export interface OcrResult {
  lines: string[];
  language: string;
}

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
  /** Hides the windows of programs THE-VEL started (and their children), giving focus back to `restore`. */
  hideWindows?(pids: number[], restore?: number, opts?: { behind?: boolean }): Promise<{ hidden: number }>;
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
  /**
   * Optional reading helpers for the human-like last resort (a driver without them simply cannot use those ways).
   * `wakeAccessibility`: asks the window's own UI Automation/MSAA provider for its tree the way any assistive tool does (Chromium builds
   * its accessibility tree on the first such request). Never changes a setting. Returns how many windows were asked.
   */
  wakeAccessibility?(window: DesktopWindow): Promise<{ asked: number }>;
  /** Copies a control's text through the clipboard (saved and restored). `keys: false` never sends a key (background-safe). */
  copyText?(window: DesktopWindow, snapshot: number, id: string, opts: { keys: boolean }): Promise<CopyResult>;
  /** Screen capture of the window, then Windows.Media.Ocr. Reads pixels only. */
  ocrWindow?(window: DesktopWindow): Promise<OcrResult>;
  /** Answers the program's own "choose a folder" box with this folder; `chosen: false` when no such box is open. */
  chooseFolder?(window: DesktopWindow, folder: string): Promise<{ chosen: boolean; title?: string }>;
  /** Cancels whatever is running and releases everything (the stop control). The driver starts again on the next call. */
  abort(): void;
  close(): void;
}
