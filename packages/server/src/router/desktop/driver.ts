/**
 * The desktop driver interface: what Harness-Studio needs from an operating system's accessibility API to chat with a desktop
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
  minimized?: boolean;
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
  /**
   * UI Automation patterns this control actually supports ("invoke", "select", "toggle", "expand",
   * "value", "text", "scroll"). A control's `type` is only a hint: a custom-drawn card can be a
   * Pane and still be invokable. Present only when the transport reports it.
   */
  patterns?: string[];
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

/**
 * One word OCR read, with where it was on the capture. `rect` is in capture pixels,
 * whose origin is the window's top-left and whose scale is the capture's (not the screen's).
 */
export interface OcrWord {
  text: string;
  rect: [number, number, number, number];
  /** 0..1, how sure the engine is of this word. */
  confidence?: number;
}

/** The text a screen capture of the window shows, read by the operating system's own OCR (no service, nothing leaves the machine). */
export interface OcrResult {
  lines: string[];
  language: string;
  /**
   * Every word with its box, in reading order. This is what lets the harness *find* something
   * ("New chat") that the accessibility tree does not expose and click its centre, instead of
   * only being able to read a reply back.
   */
  words?: OcrWord[];
}

/** Where a window's pixels were written, for a vision model to look at. */
export interface WindowCapture {
  path: string;
  width: number;
  height: number;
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
  /** `path`: another installed app has the same file name, so only windows of the program at this path count. */
  listWindows(target: { exe?: string; pids?: number[]; path?: string }): Promise<DesktopWindow[]>;
  /** Every program's shown windows, front to back (operate.ts decides which may be touched). */
  listAll?(): Promise<DesktopWindow[]>;
  /** Scrolls the control (or the window's largest scrolling part) by a page, without mouse or key; false at the end or when nothing scrolls. */
  scroll?(window: DesktopWindow, snapshot: number, id: string | undefined, direction: "up" | "down"): Promise<boolean>;
  /** The process chain from `pid` up to the root, pid first. */
  ancestors(pid: number): Promise<Array<{ pid: number; exe: string }>>;
  foregroundInfo(): Promise<ForegroundInfo>;
  /** Hides the windows of programs Harness-Studio started (and their children), giving focus back to `restore`. */
  hideWindows?(pids: number[], restore?: number, opts?: { behind?: boolean }): Promise<{ hidden: number }>;
  /** From now on and for `ms`, every window these programs show stays out of the user's sight from its first moment (still readable). */
  veilWindows?(pids: number[], restore: number | undefined, ms: number): Promise<{ hidden: number }>;
  /** Before a step that only works in front: the window is made invisible, so that coming forward covers nothing. */
  startedPrograms?(pid: number): Promise<{ taken: boolean; programs: Array<{ pid: number; name: string }> }>;
  /** For `ms` from now, an app that raises itself is put behind the window the user is in; one the user goes to is left in front. */
  stayBehind?(window: DesktopWindow, user: number, ms: number): Promise<{ returned: number }>;
  /** While a window is worked in: above the others but unseen and letting clicks through, so its page keeps drawing where another window covers it. */
  lift?(window: DesktopWindow, user: number): Promise<{ ok: boolean }>;
  lower?(window: DesktopWindow): Promise<{ ok: boolean }>;
  holdUnseen?(window: DesktopWindow): Promise<{ ok: boolean }>;
  /** After it: `restore` is in front again and the window lies below the others, looking as it did. */
  letBack?(window: DesktopWindow, restore?: number): Promise<{ ok: boolean }>;
  /** Brings the window to the front; `ok` says whether it is there now. */
  foreground(window: DesktopWindow): Promise<{ ok: boolean; foreground: ForegroundInfo }>;
  snapshot(window: DesktopWindow, limits?: SnapshotLimits): Promise<WindowSnapshot>;
  /** The text in an input control, or null when it has no readable value. */
  readValue(snapshot: number, id: string): Promise<string | null>;
  /** Puts text into an empty input. Throws NOT_EMPTY rather than overwrite what the user wrote. */
  insert(window: DesktopWindow, snapshot: number, id: string, text: string, mode: InsertMode): Promise<InsertResult>;
  clear(snapshot: number, id: string): Promise<boolean>;
  /** Makes a web page notice text just put into this box, with keys sent to the app itself while it stays behind. False when that cannot be done. */
  nudge?(window: DesktopWindow, snapshot: number, id: string): Promise<boolean>;
  /** A key chord such as ENTER, CTRL+ENTER or CTRL+SHIFT+O, after the focus guard. `focus` first focuses that control. */
  press(window: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void>;
  /** Invokes (or selects, or toggles) a control, never by mouse. Regenerate, delete, upgrade and sign-out like names are refused by the driver itself. */
  invoke(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string>;
  /**
   * Last resort: clicks the centre of a control's rectangle, for an affordance the app draws but
   * exposes no invoke/select/toggle pattern for. The point is always derived from a node (or an OCR
   * word box) the caller found, never free-form pixels, and it is refused for the same dangerous
   * names `invoke` refuses. Optional: a transport that cannot click simply has no fallback.
   */
  clickPoint?(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string>;
  /** Clicks one point given in the window's own rectangle, after the same foreground guard. */
  clickAt?(window: DesktopWindow, point: [number, number], opts?: { background?: boolean }): Promise<void>;
  /** Opens a dropdown or menu (ExpandCollapse, else Invoke). `background`: also while another window is in front. Returns the control's name. */
  expand(window: DesktopWindow, snapshot: number, id: string, opts?: { background?: boolean }): Promise<string>;
  /** Closes an opened dropdown through the control itself (no key, no focus); false when it has no such way. */
  collapse?(window: DesktopWindow, snapshot: number, id: string): Promise<boolean>;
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
  /** Writes the window's pixels to a temporary PNG (for the vision fallback) and returns where. */
  captureWindow?(window: DesktopWindow): Promise<WindowCapture>;
  /** Answers the program's own "choose a folder" box with this folder; `chosen: false` when no such box is open. */
  chooseFolder?(window: DesktopWindow, folder: string): Promise<{ chosen: boolean; title?: string }>;
  /** Cancels whatever is running and releases everything (the stop control). The driver starts again on the next call. */
  abort(): void;
  close(): void;
}
