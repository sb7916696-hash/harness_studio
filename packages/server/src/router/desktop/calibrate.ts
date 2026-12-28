/**
 * Talking to a chat window, generically: `converse` sends one message and reads the reply, `calibrate` proves it with a
 * harmless probe and works out the profile. Both go only through the DesktopDriver; they never click anything found in a reply.
 */
import { copiedReply, fragmented, needsExact } from "./reply-readers.js";
import { describeActivity, readActivity } from "./activity.js";
import { isCdpWindow } from "./cdp-driver.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type InsertMode, type UiaNode, type WindowSnapshot } from "./driver.js";
import { fenced } from "./file-reply.js";
import { dismissControls } from "./app-assistant.js";
import { chatMemory, newChatControl } from "./harness-chat.js";
import { chooseWindow, chromeNames, classifyScreen, contentLines, extractReply, findInput, looksBusy, looksSent, looksSubmitting, shownAsSent, matchInput, under, couldNotConnect, norm, OWN_MESSAGE, sendIsOff, stillOpening, refusalLine, refusesModel, retryNotice, sendButtons, signatureOf, type InputSignature } from "./heuristics.js";
import type { DesktopProfile } from "./profiles.js";

/** The app's own attempts at reaching its model before it is given up. */
const MAX_APP_RETRIES = 3;

export const PROBE_PROMPT = "Reply with exactly one word: PONG";

export class DesktopRunError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DesktopRunError";
  }
}

export interface Stage {
  stage: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface Timing {
  pollMs: number;
  quietMs: number;
  replyTimeoutMs: number;
  settleMs: number;
}
export const DEFAULT_TIMING: Timing = { pollMs: 300, quietMs: 1500, replyTimeoutMs: 300_000, settleMs: 800 };

/** Reads a reply that UI Automation shows no text for (clipboard copy, OCR, the local vision model). `baseline` runs before the send; `read` while waiting for the reply. */
export interface AltReader {
  baseline(snap: WindowSnapshot): Promise<void>;
  read(snap: WindowSnapshot, prompt: string): Promise<{ text: string; via: "clipboard" | "ocr" | "vlm" } | null>;
  /** Clipboard, OCR or the vision model returned text at least once: the window is readable that way. */
  readonly sawText: boolean;
}

const BUSY_TIMEOUT_FACTOR = 4;
/** How long a view without a message box is watched after a send before it counts as something covering the chat. */
const VIEW_CHANGE_MS = 30_000;
const PROGRESS_EVERY_MS = 15_000;
/** How long the text must stand still once the app's own Stop button has gone. */
const DONE_QUIET_MS = 600;
/** How often a sent message is looked for: a send shows within a fraction of a second. */
const SENT_POLL_MS = 150;

export interface ConverseOptions {
  signal?: AbortSignal;
  timing?: Partial<Timing>;
  /** A profile to start from (its way of finding the input and sending is tried first). */
  profile?: DesktopProfile | null;
  /** Start a fresh chat first, with this shortcut (only when the profile or the registry has one). */
  newChatShortcut?: string | null;
  onStage?: (s: Stage) => void;
  /** Told now and then what the app is doing while its answer is not finished. */
  onProgress?: (line: string) => void;
  /** No focus change and no key: the prompt goes in through the value pattern and is sent by invoking a send control. Fails (NO_SEND) when that is not possible. */
  background?: boolean;
  /** The user wants apps kept in the background: a window that would have to come forward is not used (a DevTools page never has to). */
  keepBehind?: boolean;
  /** Called while the window shows no text (an app with accessibility off): asks it for its accessibility tree. */
  wake?: () => Promise<unknown>;
  /** Kept behind, but it is the harness's own window: the driver gives it the keys out of sight. */
  keysUnseen?: boolean;
  /** The caller has already opened the chat this message belongs in: another new one would lose the conversation. */
  chatChosen?: boolean;
  /** Read the reply by clipboard copy or OCR when UI Automation shows no new text for `altAfterMs`. */
  altReader?: AltReader;
  /** How long UI Automation text gets before the other readers are tried (default: a third of the reply timeout, at most 8 s). */
  altAfterMs?: number;
  /** Stop as soon as the message has left the box: the caller reads the answer itself (a connect that must not wait for a model). */
  stopAfterSend?: boolean;
  /** Called once the message has left the box, before the answer is read. */
  onSent?: () => Promise<void>;
}

export interface Learned {
  input: InputSignature;
  insert: "value" | "paste";
  send: DesktopProfile["send"];
  quietMs: number;
  reply: string;
  echoFound: boolean;
  timedOut: boolean;
  clipboardRestored: boolean;
  /** Which reading way produced the reply: UI Automation text, a clipboard copy, OCR, the local vision model or the app's own CDP. */
  readVia: "uia" | "clipboard" | "ocr" | "vlm" | "cdp";
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) return reject(new DesktopRunError("STOPPED", "stopped"));
    const t = setTimeout(() => resolve(), ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new DesktopRunError("STOPPED", "stopped")); }, { once: true });
  });

function checkStop(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new DesktopRunError("STOPPED", "stopped");
}

/** Text only Harness-Studio writes into a message box: its test message, or a prompt of its own. */
export function isOwnText(text: string): boolean {
  const t = norm(text);
  return t === norm(PROBE_PROMPT) || OWN_MESSAGE.test(t);
}

/** Driver errors become run errors with the same code. */
async function guarded<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof DesktopDriverError) throw new DesktopRunError(e.code, e.message);
    throw e;
  }
}

/** A snapshot that waits for an app that builds its accessibility tree lazily (Chromium does) or is loading to have one. */
const STILL_LOADING = /\b(loading|connecting|starting( up)?|please wait|setting up|launching|hang tight)\b/i;
/** A window that is only a start picture: no message box, and it says it is loading or shows nothing but its own frame. */
export function isStartScreen(snap: WindowSnapshot): boolean {
  if (findInput(snap.nodes) !== null) return false;
  const own = norm(snap.title);
  const said = snap.nodes.filter((n) => norm(n.name) !== "" && norm(n.name) !== own && !["Window", "TitleBar", "MenuBar", "MenuItem"].includes(n.type) && !/^(minimi[sz]e|maximi[sz]e|restore|close|system)$/i.test(norm(n.name)));
  return said.length <= 3 || (said.length <= 12 && said.some((n) => norm(n.name).length <= 60 && STILL_LOADING.test(n.name)));
}

export async function readyWindow(driver: DesktopDriver, win: DesktopWindow, signal?: AbortSignal, wake?: () => Promise<unknown>): Promise<WindowSnapshot> {
  let snap: WindowSnapshot | null = null;
  // An app or DevTools page that has just been started shows its title or a loading frame: wait adaptively (up to ~60-90 s) instead of giving up after a few seconds.
  const maxAttempts = win.className === "Chrome_CDP" ? 90 : 75;
  const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem"]);
  const LOADING_REGEX = /\b(loading|connecting|starting up|please wait|setting up|launching|hang tight)\b/i;
  const RETRY_REGEX = /\b(retry|try again|reload|reconnect|keep trying)\b/i;
  const NETWORK_ERR_REGEX = /\b(internet|network|offline|trouble connecting|connection lost|no connection)\b/i;

  const closed = new Set<string>();
  for (let i = 0; i < maxAttempts; i++) {
    checkStop(signal);
    snap = await guarded(driver.snapshot(win));
    const own = norm(snap.title);
    const lines = contentLines(snap.nodes).filter((l) => norm(l) !== own);
    const hasInput = findInput(snap.nodes) !== null;

    // Check for network drop or retry buttons (e.g. slow connection prompts)
    const retryBtn = snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && RETRY_REGEX.test(norm(n.name)));
    if (retryBtn !== undefined && lines.some((l) => NETWORK_ERR_REGEX.test(l) || RETRY_REGEX.test(l))) {
      await driver.invoke(win, snap.seq, retryBtn.id, { background: true }).catch(() => undefined);
      await sleep(1200, signal);
      continue;
    }

    // If an editable message box is present, the app has mounted its chat UI
    if (hasInput) return snap;

    // A notice over the chat ("Update available" with a Cancel or a cross in its corner) hides the message box: it is put away.
    const notice = dismissControls(snap.nodes, snap.rect).find((n) => !closed.has(norm(n.name) + "@" + n.rect.join(",")));
    if (notice !== undefined && closed.size < 4) {
      closed.add(norm(notice.name) + "@" + notice.rect.join(","));
      await driver.invoke(win, snap.seq, notice.id, { background: true }).catch(() => undefined);
      await sleep(400, signal);
      continue;
    }

    // A landing page ("select a chat", a history list) is not loading and not ready: return it so
    // the caller opens a chat, instead of waiting for a message box that will never appear.
    const screen = classifyScreen(snap.nodes);
    if (screen.kind === "landing") return snap;

    // If still in a loading state or only showing a splash screen, keep polling adaptively
    const stillLoading = screen.kind === "loading" || lines.some((l) => LOADING_REGEX.test(l));
    if (!stillLoading && lines.length >= 3) {
      return snap;
    }
    // A window that exposes nothing at all after a few looks will not grow an accessibility tree by waiting:
    // an Electron/Chromium app with accessibility off is reached through its DevTools page instead. Say so in
    // a couple of seconds, so that way in can be started, rather than sitting out the whole budget here.
    if (snap.nodes.length <= 1 && i >= 5) {
      throw new DesktopRunError("NOT_INSPECTABLE", "not inspectable: UI Automation shows no controls in this window (" + snap.nodes.length + "); it draws its own interface or keeps it from accessibility tools");
    }

    // Chromium builds its accessibility tree only when something asks for it: ask immediately if empty, then poll adaptively.
    if (i === 0 && wake !== undefined) await wake().catch(() => undefined);
    const delayMs = i < 5 ? 200 : i < 15 ? 350 : 600;
    await sleep(delayMs, signal);
  }
  throw new DesktopRunError("NOT_INSPECTABLE", "not inspectable: " + (win.className === "Chrome_CDP" ? "the DevTools page" : "UI Automation") + " shows no text and no message box in this window (" + (snap?.nodes.length ?? 0) + " controls). It may still be loading, or it may draw its own interface or keep it from accessibility tools. Nothing was typed.");
}

const FOREGROUND_TRIES = 6;
/** How long an app that has the message gets to empty its box. */
const SLOW_SEND_MS = 30_000;
/** Programs seen to notice text only once a key arrives: it is sent at once, without waiting for the Send button first. */
const noticesKeysOnly = new Set<string>();
/** How long an app that says it is still opening the chat is waited for. */
const OPENING_MS = 10_000;
/** How long Send may stay switched off with the text in the box before keys are tried all the same. */
const SEND_READY_MS = 6_000;

/** Windows refuses to bring a window forward while the user is busy in another one: asked a few times before giving up. */
async function foregroundWindow(driver: DesktopDriver, win: DesktopWindow, pauseMs: number, signal?: AbortSignal): Promise<void> {
  let r = await guarded(driver.foreground(win));
  for (let attempt = 1; attempt < FOREGROUND_TRIES && !r.ok; attempt++) {
    await sleep(pauseMs, signal);
    r = await guarded(driver.foreground(win));
  }
  if (!r.ok) throw new DesktopRunError("FOREGROUND", "could not bring the window to the front (the foreground belongs to " + r.foreground.exe + "); nothing was sent");
}

/** The input in a snapshot: by the profile's way when there is one, else generically. */
function inputIn(nodes: UiaNode[], profile?: DesktopProfile | null): UiaNode | null {
  if (profile != null) {
    const hit = matchInput(profile.input, nodes);
    if (hit !== null) return hit;
  }
  return findInput(nodes)?.node ?? null;
}

type SendWay = DesktopProfile["send"];
const sameWay = (a: SendWay, b: SendWay) => a.method === b.method && a.button?.name === b.button?.name;

/**
 * One message in, one reply out. Brings the window forward, finds the input, inserts the prompt, sends it (Enter, else
 * Ctrl+Enter, else the send button), and reads until the new text has been still for the quiet period.
 */
export async function converse(driver: DesktopDriver, win: DesktopWindow, prompt: string, opts: ConverseOptions = {}): Promise<Learned> {
  const timing = { ...DEFAULT_TIMING, ...opts.timing };
  const { signal } = opts;
  const profile = opts.profile ?? null;
  const stage = async <T>(name: string, work: () => Promise<T>, detail: (r: T) => string): Promise<T> => {
    const t0 = Date.now();
    try {
      const r = await work();
      opts.onStage?.({ stage: name, ok: true, detail: detail(r), ms: Date.now() - t0 });
      return r;
    } catch (e) {
      opts.onStage?.({ stage: name, ok: false, detail: (e as Error).message, ms: Date.now() - t0 });
      throw e;
    }
  };

  // Windows keeps another window in front while the user works in it: the message then goes in and out through the controls
  // themselves (no key, no focus change), where the app allows that. Where it does not, the refusal is what is reported.
  const kept = opts.keepBehind === true && !isCdpWindow(win);
  let background = opts.background === true || kept;
  let refusedFront: DesktopRunError | null = kept ? new DesktopRunError("NEEDS_FRONT", "this app takes a message only with its window in front, and apps are kept in the background") : null;
  if (!background) {
    await stage("foreground", () => foregroundWindow(driver, win, timing.pollMs * 6, signal), () => "the app's window is in front").catch((e: unknown) => {
      if (!(e instanceof DesktopRunError) || e.code !== "FOREGROUND") throw e;
      refusedFront = e;
      background = true;
    });
  }
  /** Behind another window, a step that cannot be done through the controls is reported as the focus refusal it comes from. */
  const stillBehind = (why: string): DesktopRunError | null => (refusedFront === null ? null : new DesktopRunError((refusedFront as DesktopRunError).code, (refusedFront as DesktopRunError).message + " (sending through its controls did not work: " + why + ")"));
  let snap = await stage("snapshot", () => readyWindow(driver, win, signal, opts.wake), (s) => s.nodes.length + " controls, " + contentLines(s.nodes).length + " text lines" + (s.truncated ? " (cut at the limit)" : ""));

  const existingLines = contentLines(snap.nodes);
  const occupiedWithOtherWork = opts.chatChosen !== true && existingLines.length > 3 && !existingLines.some(isOwnText);
  /** True when the screen changed after a navigation step: a pressed key that did nothing is not progress. */
  const changedFrom = (before: UiaNode[], after: UiaNode[]): boolean => {
    if (after.length !== before.length) return true;
    const key = (n: UiaNode) => n.id + ":" + n.type + ":" + norm(n.name) + ":" + norm(n.value ?? "");
    return after.some((n, i) => key(n) !== key(before[i]!));
  };
  if (opts.newChatShortcut != null && opts.newChatShortcut !== "") {
    await stage("new chat", async () => {
      const before = snap.nodes;
      await guarded(driver.press(win, opts.newChatShortcut!));
      await sleep(1500, signal);
      snap = await guarded(driver.snapshot(win));
      // Say whether the press actually did anything; the caller can then try a control instead of
      // discovering much later that it is on a start screen.
      return changedFrom(before, snap.nodes);
    }, (did) => "sent " + opts.newChatShortcut + (did ? "" : " (nothing on screen changed)"));
  } else if (occupiedWithOtherWork) {
    // App is already doing other work/session: find a New Chat control or press standard shortcut to isolate
    await stage("isolate session", async () => {
      const before = snap.nodes;
      const btn = newChatControl(snap.nodes, { hint: profile?.newChatButton });
      if (btn !== undefined) {
        await driver.invoke(win, snap.seq, btn.id, { background: true }).catch(() => undefined);
      } else {
        const fallbackShortcut = profile?.newChatShortcut ?? "ctrl+shift+o";
        await guarded(driver.press(win, fallbackShortcut)).catch(() => undefined);
      }
      await sleep(1500, signal);
      snap = await guarded(driver.snapshot(win));
      return changedFrom(before, snap.nodes);
    }, (did) => "started new chat session to isolate from prior work in the app" + (did ? "" : " (nothing on screen changed)"));
  }

  let input = inputIn(snap.nodes, profile);
  if (input === null) {
    // A window that is still mounting its chat UI may take a while over a slow link. But a window
    // that is plainly on a landing screen (a history list, a "select a new chat" prompt) will never
    // grow a message box by waiting, so say so at once and let the caller open a chat instead of
    // blocking for the whole timeout.
    const screen = classifyScreen(snap.nodes);
    if (screen.kind === "landing") {
      throw new DesktopRunError("NO_INPUT", "the app is showing a start screen with no message box: a chat has to be opened first (" + screen.evidence.join("; ") + "); nothing was typed");
    }
    // If the window opened but the chatbox is still mounting or loading over slow internet/system load, wait adaptively up to 45s
    const inputUntil = Date.now() + Math.min(45_000, timing.replyTimeoutMs);
    let lastShape: string | null = null;
    let still = 0;
    while (input === null && Date.now() < inputUntil) {
      checkStop(signal);
      await sleep(800, signal);
      snap = await guarded(driver.snapshot(win));
      input = inputIn(snap.nodes, profile);
      if (input !== null) break;
      const settled = classifyScreen(snap.nodes);
      if (settled.kind === "landing") {
        throw new DesktopRunError("NO_INPUT", "the app is showing a start screen with no message box: a chat has to be opened first (" + settled.evidence.join("; ") + "); nothing was typed");
      }
      // An empty tree is not evidence of anything: a Chromium window hands out its controls lazily
      // (and the caller wakes it). Only a tree with content that stops changing proves the screen has
      // finished drawing and simply has nowhere to type.
      const shape = snap.nodes.map((n) => n.type + ":" + norm(n.name)).join("|");
      if (shape === "") {
        still = 0;
        continue;
      }
      still = shape === lastShape ? still + 1 : 1;
      lastShape = shape;
      if (still >= 3 && settled.kind === "unknown") {
        throw new DesktopRunError("NO_INPUT", "no message box found in the window: nothing was typed");
      }
    }
  }
  if (input === null) throw new DesktopRunError("NO_INPUT", "no message box found in the window: nothing was typed");
  const choice = findInput(snap.nodes);
  const signature: InputSignature = profile?.input ?? (choice !== null && choice.node.id === input.id ? signatureOf(choice) : { type: input.type, automationId: input.automationId, name: input.name, className: input.className, multiline: input.rect[3] - input.rect[1] >= 40 });
  await stage("input", async () => input, (n) => (n === null ? "" : n.type + (n.automationId !== "" ? " #" + n.automationId : "") + (n.name !== "" ? ' "' + n.name.slice(0, 40) + '"' : "")));

  /**
   * Empties the box, which holds only the harness's own text. An editor that did not notice text being set for it does not notice it being
   * removed either (the old text goes out with the next message): with the keys at hand it is removed as a person would.
   */
  const emptyBox = async (box: UiaNode): Promise<void> => {
    await guarded(driver.clear(snap.seq, box.id)).catch(() => false);
    if (background && opts.keysUnseen !== true) return;
    await driver.press(win, "CTRL+A", { snapshot: snap.seq, id: box.id }).catch(() => undefined);
    await driver.press(win, "DELETE", { snapshot: snap.seq, id: box.id }).catch(() => undefined);
  };

  // A message of Harness-Studio's own that never left (an earlier run was stopped, or the app covered its box) is taken out first.
  const draftIn = input.id;
  const draft = await Promise.resolve().then(() => driver.readValue(snap.seq, draftIn)).catch(() => null);
  if (draft !== null && isOwnText(draft)) {
    await stage("own draft", async () => {
      await emptyBox(input!);
      snap = await guarded(driver.snapshot(win));
      input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
    }, () => "removed an earlier unsent message of Harness-Studio's");
    if (input === null) throw new DesktopRunError("NO_INPUT", "the message box disappeared; nothing more was sent");
  }

  // What the chat held before must be on screen first, or it would look like news after the send.
  for (const until = Date.now() + Math.min(OPENING_MS, timing.replyTimeoutMs); Date.now() < until && stillOpening(snap.nodes); ) {
    await sleep(300, signal);
    snap = await guarded(driver.snapshot(win));
    input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
  }
  const before = contentLines(snap.nodes);
  // Only a window whose text cannot be read needs to know what its pixels and Copy buttons gave before.
  if (before.length === 0) await opts.altReader?.baseline(snap).catch(() => undefined);
  const promptKey = norm(prompt).slice(0, 30);

  // Some editors show text that was set for them without noticing it (no Send button appears, Enter does nothing): there it is pasted.
  const modes: Array<"value" | "paste"> = background && opts.keysUnseen !== true ? ["value"] : profile?.insert === "paste" ? ["paste"] : profile?.insert === "value" ? ["value", "paste"] : ["value", "paste"];
  let usedInsert: "value" | "paste" = "value";
  let usedSend: SendWay | null = null;
  let clipboardRestored = true;

  /**
   * The message box is not there after a send was tried. Null: the message left and the view changed. A node: the box came back.
   * Otherwise something covers the chat (a dialog about a sign-in, a model or a limit): what it says is the failure.
   */
  const boxGone = async (): Promise<UiaNode | null> => {
    const first = norm(prompt.split(/\r?\n/)[0] ?? "").slice(0, 30);
    // A view that opens for the new conversation can take a good while to draw anything.
    const until = Date.now() + Math.min(VIEW_CHANGE_MS, timing.replyTimeoutMs);
    do {
      snap = await guarded(driver.snapshot(win));
      if (looksSent(first, null, before, contentLines(snap.nodes))) return null;
      const back = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
      if (back !== null) return back;
      await sleep(400, signal);
    } while (Date.now() < until);
    const covering = snap.nodes;
    const shown = contentLines(covering).filter((l) => !before.includes(l));
    const refusal = refusalLine(shown);
    // Escape closes a dialog; the message that is still in the box is then removed.
    await guarded(driver.press(win, "ESCAPE")).catch(() => undefined);
    await sleep(600, signal);
    snap = await guarded(driver.snapshot(win));
    const box = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
    if (box !== null && isOwnText((await guarded(driver.readValue(snap.seq, box.id)).catch(() => null)) ?? "")) await guarded(driver.clear(snap.seq, box.id)).catch(() => false);
    const text = shown.map(norm).filter((l) => l !== "").slice(0, 4).join(" / ").slice(0, 240);
    // A view with no new text still says something by its buttons.
    const says = text !== "" ? text : [...chromeNames(covering)].slice(0, 8).join(", ").slice(0, 240);
    if (refusal !== null) throw new DesktopRunError("LIMIT", "the app refused to answer: its window says \"" + norm(refusal).slice(0, 160) + "\" (a limit or payment is needed; nothing more was sent)");
    throw new DesktopRunError("NO_INPUT", "the message box was covered after sending was tried; nothing more was sent" + (says !== "" ? " (the app shows: \"" + says + "\")" : ""));
  };

  outer: for (const mode of modes) {
    checkStop(signal);
    // The snapshot's ids are valid until the next one: the input is looked up again after any new snapshot.
    const refind = async (): Promise<UiaNode> => {
      snap = await guarded(driver.snapshot(win));
      const again = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
      if (again === null) throw new DesktopRunError("NO_INPUT", "the message box disappeared; nothing more was sent");
      return again;
    };
    if (mode === "paste" && usedInsert === "value") input = await refind();
    const ins = await stage("insert (" + mode + ")", () => guarded(driver.insert(win, snap.seq, input!.id, prompt, mode as InsertMode)), (r) => r.method + ", clipboard " + (r.clipboardRestored ? "restored" : "NOT fully restored"))
      .catch((e: unknown) => {
        if (e instanceof DesktopRunError && (e.code === "INSERT") && mode === "value") return null;
        throw e;
      });
    if (ins === null) continue;
    usedInsert = ins.method;
    clipboardRestored = clipboardRestored && ins.clipboardRestored;

    // An app that has just opened can mount its composer late and drop what was typed before it was ready
    // (Gemini's window took the value and re-rendered a moment later). Wait until the box really holds the
    // prompt, and put it in once more if the app cleared it while loading.
    const boxState = async (): Promise<"holds" | "empty" | "unknown"> => {
      const value = await guarded(driver.readValue(snap.seq, input!.id)).catch(() => null);
      if (value !== null && norm(value).includes(promptKey)) return "holds";
      if (value !== null) {
        // An app that redraws its box leaves the old one empty: the one that is there now is what counts.
        snap = await guarded(driver.snapshot(win));
        input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
        const again = await guarded(driver.readValue(snap.seq, input!.id)).catch(() => null);
        return again !== null && norm(again).includes(promptKey) ? "holds" : "empty";
      }
      // A contenteditable composer exposes TextPattern, not ValuePattern: the snapshot is the only read.
      const now = await guarded(driver.snapshot(win));
      input = inputIn(now.nodes, profile) ?? matchInput(signature, now.nodes) ?? input;
      return input !== null && under(now.nodes, input).some((n) => norm(n.name).includes(promptKey)) ? "holds" : "unknown";
    };
    if ((await boxState()) === "empty") {
      const until = Date.now() + Math.min(20_000, timing.replyTimeoutMs);
      let holds = false;
      while (!holds && Date.now() < until) {
        await sleep(500, signal);
        holds = (await boxState()) === "holds";
      }
      if (!holds) {
        // Still loading and the draft was replaced: the same text goes into the box that is there now.
        const now = await guarded(driver.snapshot(win));
        const box = inputIn(now.nodes, profile) ?? matchInput(signature, now.nodes);
        if (box !== null) {
          input = box;
          await guarded(driver.insert(win, now.seq, box.id, prompt, usedInsert as InsertMode)).catch(() => undefined);
        }
      }
    }

    // An app that is still opening its chat shows Send switched off for some seconds: a key pressed now would be lost.
    if (sendIsOff((snap = await guarded(driver.snapshot(win))).nodes)) {
      for (const until = Date.now() + Math.min(SEND_READY_MS, timing.replyTimeoutMs); Date.now() < until && sendIsOff(snap.nodes); ) {
        await sleep(300, signal);
        snap = await guarded(driver.snapshot(win));
      }
    }
    input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
    // This app shows its Send button only once it has noticed the text. Some pages notice it only at a key: one is sent to the app
    // itself, which stays where it is. A page that was still starting may have missed it altogether: the text is put in once more.
    if (profile?.send.method === "button") {
      const waitForSend = async (ms: number): Promise<boolean> => {
        for (const until = Date.now() + Math.min(ms, timing.replyTimeoutMs); sendButtons(snap.nodes, input!).length === 0; ) {
          if (Date.now() >= until) return false;
          await sleep(300, signal);
          snap = await guarded(driver.snapshot(win));
          input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
        }
        return true;
      };
      const nudged = async (): Promise<boolean> => {
        snap = await guarded(driver.snapshot(win));
        input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
        return (await guarded(driver.nudge?.(win, snap.seq, input!.id) ?? Promise.resolve(false)).catch(() => false)) && (await waitForSend(1_500)) && (noticesKeysOnly.add(win.exePath), true);
      };
      for (let again = 0; again < 3 && !(await waitForSend(again > 0 ? 2_000 : noticesKeysOnly.has(win.exePath) ? 0 : 700)) && !(await nudged()); again++) {
        if (!(await guarded(driver.clear(snap.seq, input!.id)).catch(() => false))) break;
        await sleep(500, signal);
        snap = await guarded(driver.snapshot(win));
        input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
        await stage("insert again (the app had not noticed the text)", () => guarded(driver.insert(win, snap.seq, input!.id, prompt, usedInsert as InsertMode)), (r) => r.method);
        snap = await guarded(driver.snapshot(win));
        input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
      }
    }

    const ways: SendWay[] = [];
    const add = (w: SendWay) => { if (!ways.some((x) => sameWay(x, w))) ways.push(w); };
    // An app out of sight: its own Send button needs no focus, a key does (and the user may be working in another window).
    if (background) for (const b of sendButtons(snap.nodes, input!).slice(0, 1)) add({ method: "button", button: { name: b.node.name, automationId: b.node.automationId } });
    if (!background || opts.keysUnseen === true) {
      if (profile !== null) add(profile.send);
      add({ method: "enter" });
      add({ method: "ctrl-enter" });
    }
    // The buttons are looked for after the keys failed: a Send button is often enabled only once the text is in.
    let buttonsAdded = false;
    for (let w = 0; ; w++) {
      if (w >= ways.length && !buttonsAdded) {
        buttonsAdded = true;
        snap = await guarded(driver.snapshot(win));
        input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
        // A chat that is still answering something else holds the message back: no other button is pressed to force it.
        if (looksBusy(snap.nodes)) {
          await guarded(driver.clear(snap.seq, input.id)).catch(() => false);
          throw new DesktopRunError("NO_SEND", "the app is still working on an earlier request, so the message was not sent; it was removed from the message box");
        }
        for (const b of sendButtons(snap.nodes, input!).slice(0, 3)) add({ method: "button", button: { name: b.node.name, automationId: b.node.automationId } });
        // A window that has just opened can still be loading: its send control appears (or becomes enabled)
        // only once the composer is ready. Wait for it instead of giving up on the first look.
        if (sendButtons(snap.nodes, input!).length === 0) {
          const until = Date.now() + Math.min(SLOW_SEND_MS, timing.replyTimeoutMs);
          while (sendButtons(snap.nodes, input!).length === 0 && Date.now() < until) {
            await sleep(600, signal);
            snap = await guarded(driver.snapshot(win));
            input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
            for (const b of sendButtons(snap.nodes, input!).slice(0, 3)) add({ method: "button", button: { name: b.node.name, automationId: b.node.automationId } });
          }
        }
      }
      if (w >= ways.length) break;
      const way = ways[w]!;
      checkStop(signal);
      let target = input;
      const sendNow = async () => {
        if (way.method === "button") {
          snap = await guarded(driver.snapshot(win));
          target = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? target;
          const b = sendButtons(snap.nodes, target).find((x) => (way.button?.automationId !== "" && x.node.automationId === way.button?.automationId) || norm(x.node.name) === norm(way.button?.name ?? "")) ?? sendButtons(snap.nodes, target)[0];
          if (b === undefined) throw new DesktopRunError("NO_SEND", "the send button is not there");
          await guarded(driver.invoke(win, snap.seq, b.node.id, background ? { background: true } : undefined));
        } else {
          await guarded(driver.press(win, way.method === "enter" ? "ENTER" : "CTRL+ENTER", { snapshot: snap.seq, id: input!.id }));
        }
      };
      const beforeSend = snap.nodes;
      const sent = await stage("send (" + way.method + (way.button !== undefined ? ': "' + way.button.name + '"' : "") + ")", async () => {
        await sendNow();
        const t0 = Date.now();
        // Some apps take seconds to open a conversation before the box empties: when the app shows it has the message, wait.
        let limit = 2500;
        while (Date.now() - t0 < limit) {
          await sleep(SENT_POLL_MS, signal);
          if (limit === 2500 && Date.now() - t0 >= 1600) {
            snap = await guarded(driver.snapshot(win));
            input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
            // Kept behind the user's windows, waiting longer cannot help: the message either left or it did not.
            if (looksSubmitting(snap.nodes) && refusedFront === null) limit = Math.min(SLOW_SEND_MS, timing.replyTimeoutMs);
          }
          // Read the box; if it has no readable value, read the conversation instead.
          let value: string | null = null;
          if (way.method !== "button") value = await guarded(driver.readValue(snap.seq, input!.id)).catch(() => null);
          if (value !== null && looksSent(promptKey, value, before, before)) return true;
          // The box that was typed into can be gone (a new conversation draws its own): what the window shows now is what counts.
          snap = await guarded(driver.snapshot(win));
          const again = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
          const held = value ?? (again === null ? null : await guarded(driver.readValue(snap.seq, again.id)).catch(() => null));
          const stillThere = held !== null && norm(held).includes(promptKey);
          if (shownAsSent(promptKey, beforeSend, snap.nodes, [input!, ...(again !== null ? [again] : [])], stillThere ? prompt : "")) return true;
          if (value === null || way.method === "button" || (again !== null && again.id !== input!.id)) {
            const v2 = again === null ? null : await guarded(driver.readValue(snap.seq, again.id)).catch(() => null);
            if (looksSent(promptKey, v2, before, contentLines(snap.nodes))) return true;
          }
          if (again !== null) input = again;
        }
        return false;
      }, (ok) => (ok ? "left the message box" : "the message is still in the box")).catch((e: unknown) => {
        // Out of sight a key can be refused because the user is in another window: nothing was sent, and the next way is tried.
        if (background && way.method !== "button" && e instanceof DesktopRunError && e.code === "GUARD") return false;
        throw e;
      });
      if (sent) {
        usedSend = way;
        break outer;
      }
      // Not sent: take the app's snapshot again for the next way.
      snap = await guarded(driver.snapshot(win));
      let still = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
      // Without the box no further key is pressed: an old control id would point at something else.
      if (still === null) {
        // Kept behind the user's windows, waiting for the view to change cannot prove anything: the refusal is the answer.
        if (refusedFront !== null) throw stillBehind("the message box disappeared without the message leaving");
        const after = await boxGone();
        if (after === null) {
          usedSend = way;
          break outer;
        }
        still = after;
      }
      input = still;
    }
    // None of the ways sent it with this insert mode: empty the box and try the next mode.
    snap = await guarded(driver.snapshot(win));
    const box = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
    if (box !== null) {
      input = box;
      await emptyBox(box);
    }
    usedInsert = mode;
  }
  if (usedSend === null) throw stillBehind("no send control took the message") ?? new DesktopRunError("NO_SEND", "the message could not be sent (Enter, Ctrl+Enter and the send button were tried); it was removed from the message box");

  await opts.onSent?.();

  // The message is out. A caller that only needed to prove the way in (a connect before a real prompt) stops here:
  // waiting for a model's answer would make connecting as slow as the app's own thinking.
  if (opts.stopAfterSend === true) {
    opts.onStage?.({ stage: "send", ok: true, detail: "the message left the box", ms: 0 });
    return { input: signature, insert: usedInsert, send: usedSend, quietMs: Math.max(1500, timing.quietMs), reply: "", echoFound: false, timedOut: false, clipboardRestored, readVia: "uia" };
  }

  // Read until the new text has stopped changing.
  const started = Date.now();
  let last = "";
  let lastChange = Date.now();
  let maxGap = 0;
  let extracted = { text: "", lines: [] as string[], echoFound: false };
  let timedOut = false;
  let readVia: Learned["readVia"] = "uia";
  let lastAlt: { text: string; via: "clipboard" | "ocr" | "vlm" } | null = null;
  const altAfterMs = opts.altAfterMs ?? Math.min(2500, Math.floor(timing.replyTimeoutMs / 3));
  const quietMs = Math.max(profile?.quietMs ?? 0, timing.quietMs);
  // A model that is still visibly working (deep reasoning, research) gets far longer than one that went silent.
  const busyLimitMs = timing.replyTimeoutMs * BUSY_TIMEOUT_FACTOR;
  let said = "";
  let saidAt = started;
  /** The app was seen working (its Stop button) on this message: once that is gone, the answer is done. */
  let sawBusy = false;
  /** The lines on screen that are code blocks. */
  let codes = new Set<string>();
  let lastNodes: UiaNode[] = [];
  while (true) {
    const elapsed = Date.now() - started;
    const stepMs = opts.timing?.pollMs !== undefined ? timing.pollMs : elapsed < 4_000 ? timing.pollMs : elapsed < 15_000 ? 700 : 1200;
    await sleep(stepMs, signal);
    const s = await guarded(driver.snapshot(win));
    const shown = contentLines(s.nodes);
    codes = new Set(contentLines(s.nodes.filter((n) => n.code === true)));
    lastNodes = s.nodes;
    extracted = extractReply(before, shown, prompt, chromeNames(s.nodes));
    // The app says it will not answer (a used-up limit): what else appeared is interface text, not an answer.
    // If the prompt's echo was found, only consider limit messages that appear AFTER the prompt's echo.
    const limitCandidates = extracted.echoFound
      ? extracted.lines
      : shown.filter((l) => !before.includes(l));
    const limit = refusalLine(limitCandidates);
    if (limit !== null) throw new DesktopRunError("LIMIT", "the app refused to answer: its window says \"" + limit.replace(/\s+/g, " ").slice(0, 160) + "\" (a limit or payment is needed; nothing more was sent)");
    // The app cannot reach its model: after a few tries of its own, another way answers sooner than waiting on.
    const retry = retryNotice(s.nodes);
    if (retry !== null && retry.attempt >= MAX_APP_RETRIES) throw new DesktopRunError("NO_REPLY", "the app could not reach its model (" + retry.attempt + " tries" + (retry.reason !== "" ? ": " + norm(retry.reason).slice(0, 120) : "") + ")");
    readVia = "uia";
    // The slow readers (its Copy button, a picture of the window) are for a window that shows no text, not for a model that is thinking.
    const readable = extracted.echoFound || before.length > 0;
    if (extracted.text === "" && opts.altReader !== undefined && Date.now() - started >= altAfterMs && (!readable || (!looksBusy(s.nodes) && Date.now() - lastChange >= 15_000))) {
      // A throttled or failed read keeps what the last good one found (the screen readers are slow and are not asked on every poll).
      const alt: { text: string; via: "clipboard" | "ocr" | "vlm" } | null = (await opts.altReader.read(s, prompt).catch(() => null)) ?? lastAlt;
      if (alt !== null) {
        lastAlt = alt;
        extracted = { text: alt.text, lines: alt.text.split(/\n/), echoFound: false };
        readVia = alt.via;
      }
    }
    if (extracted.text !== last) {
      if (last !== "") maxGap = Math.max(maxGap, Date.now() - lastChange);
      last = extracted.text;
      lastChange = Date.now();
    }
    const busyNow = looksBusy(s.nodes);
    if (busyNow) sawBusy = true;
    if (last !== "" && !busyNow && Date.now() - lastChange >= (sawBusy ? Math.min(quietMs, DONE_QUIET_MS) : quietMs)) break;
    // A window that never shows one line of text — in its tree or through any reader — will not start
    // doing so by being watched for minutes (a web app whose pixels cannot be captured where it stands).
    // Saying so in seconds lets the caller read it with its window in front instead of sitting out the
    // whole reply timeout.
    if (extracted.text === "" && lastAlt === null && before.length === 0 && opts.altReader !== undefined && Date.now() - started >= Math.max(altAfterMs, 12_000) && opts.altReader.sawText !== true) {
      throw new DesktopRunError("UNREADABLE", "the message was sent, but nothing in this window can be read from where it is: UI Automation shows no text and neither its Copy control nor a capture gives any (it is probably behind other windows); its window has to be in front to read the answer");
    }
    const activity = readActivity(s.nodes, before, prompt);
    if (opts.onProgress !== undefined) {
      const doing = activity.status ?? (last !== "" ? "writing" : activity.busy ? "working" : "");
      if ((doing !== said && Date.now() - saidAt >= timing.pollMs * 4) || Date.now() - saidAt >= PROGRESS_EVERY_MS) {
        said = doing;
        saidAt = Date.now();
        opts.onProgress(describeActivity(activity, last.length, Date.now() - started));
      }
    }
    const working = activity.busy || (last !== "" && Date.now() - lastChange < 30_000);
    if (Date.now() - started > (working ? busyLimitMs : timing.replyTimeoutMs)) {
      timedOut = true;
      break;
    }
  }
  if (extracted.text === "" && opts.altReader !== undefined && before.length === 0 && !opts.altReader.sawText) throw new DesktopRunError("UNREADABLE", "the message was sent, but the window's reply cannot be read: UI Automation shows no text, no Copy control gave any text and OCR saw none (or is unavailable)");
  if (refusesModel(extracted.text)) throw new DesktopRunError("NO_MODEL", "the app cannot use the model chosen in it: its window says \"" + norm(extracted.text).slice(0, 160) + "\"");
  if (couldNotConnect(extracted.text)) throw new DesktopRunError("NO_REPLY", "the app could not reach its model: its window says \"" + norm(extracted.text).slice(0, 160) + "\"");
  if (extracted.text === "") throw new DesktopRunError("NO_REPLY", "no reply appeared within " + Math.round(timing.replyTimeoutMs / 1000) + " s");
  if (readVia === "uia" && !timedOut && (fragmented(extracted.lines) || needsExact(extracted.text, lastNodes))) {
    const copied = await copiedReply(driver, win, prompt, extracted.text, Math.min(4_000, timing.replyTimeoutMs)).catch(() => null);
    if (copied !== null) {
      extracted = { text: copied, lines: copied.split("\n"), echoFound: extracted.echoFound };
      readVia = "clipboard";
    }
  }
  opts.onStage?.({ stage: "reply", ok: true, detail: (timedOut ? "partial (timed out): " : "") + extracted.text.slice(0, 80).replace(/\s+/g, " "), ms: Date.now() - started });
  return {
    input: signature,
    insert: usedInsert,
    send: usedSend,
    quietMs: Math.min(8000, Math.max(1500, Math.round(Math.max(maxGap, timing.pollMs) * 2 + 500))),
    // A code block is given back as one (a chat shows no fences), so a file named above it can be told from the talk around it.
    reply: readVia === "uia" ? extracted.lines.map((l) => (codes.has(l) ? fenced(l) : l)).join("\n").trim() : extracted.text,
    echoFound: extracted.echoFound,
    timedOut,
    clipboardRestored,
    readVia,
  };
}

export interface CalibrationApp {
  id: string;
  exe: string;
  /** Given when another installed app has the same file name. */
  path?: string;
  newChatShortcut?: string | null;
}

export interface CalibrationResult {
  ok: boolean;
  /** not-running | not-inspectable | failed | stopped | ready */
  status: "ready" | "not-running" | "not-inspectable" | "failed" | "stopped" | "unsupported";
  reason: string;
  /** What kind of failure it was (a DesktopRunError's code). */
  code?: string;
  stages: Stage[];
  profile?: DesktopProfile;
  reply?: string;
  at: number;
}

/**
 * Connect: one harmless probe. Only a probe that comes back with PONG stores a profile.
 */
export async function calibrate(driver: DesktopDriver, app: CalibrationApp, opts: { signal?: AbortSignal; timing?: Partial<Timing>; pickWindow?: (ws: DesktopWindow[]) => DesktopWindow | null; onStage?: (s: Stage) => void; onProgress?: (line: string) => void; marker?: string; keepBehind?: boolean; quick?: boolean; onSent?: () => Promise<void> } = {}): Promise<CalibrationResult> {
  const stages: Stage[] = [];
  const record = (s: Stage) => { stages.push(s); opts.onStage?.(s); };
  const done = (status: CalibrationResult["status"], reason: string, extra: Partial<CalibrationResult> = {}): CalibrationResult => ({ ok: status === "ready", status, reason, stages, at: Date.now(), ...extra });
  const support = driver.supported();
  if (!support.ok) return done("unsupported", support.reason);
  try {
    const t0 = Date.now();
    const windows = await guarded(driver.listWindows({ exe: app.exe, ...(app.path !== undefined ? { path: app.path } : {}) }));
    const win = (opts.pickWindow ?? chooseWindow)(windows);
    record({ stage: "find window", ok: win !== null, detail: win === null ? "no visible window of " + app.exe + " (is it running and signed in?)" : '"' + win.title.slice(0, 60) + '" (pid ' + win.pid + ")", ms: Date.now() - t0 });
    if (win === null) return done("not-running", "not running: no window of " + app.exe + " is open. Start the app and sign in, then press Connect again.");
    // Quick: prove the way in without a model round-trip. Used when a real prompt follows at once (the router
    // connecting an app for the prompt, or the start-up pass): the prompt's own answer proves delivery, and a
    // connect is a couple of seconds instead of as long as the app takes to think.
    if (opts.quick === true) {
      const readyAt = Date.now();
      const snap = await readyWindow(driver, win, opts.signal);
      const found = findInput(snap.nodes);
      if (found === null) return done("failed", "the window shows no message box to type into (it may still be loading or signed out); nothing was sent");
      const buttons = sendButtons(snap.nodes, found.node);
      const first = buttons[0]?.node;
      const send: DesktopProfile["send"] = first !== undefined ? { method: "button", button: { name: first.name, automationId: first.automationId } } : { method: "enter" };
      record({ stage: "ready", ok: true, detail: 'the message box is there ("' + (found.node.name || found.node.type).slice(0, 40) + '"), ' + (first !== undefined ? 'send button "' + first.name + '"' : "Enter"), ms: Date.now() - readyAt });
      const profile: DesktopProfile = {
        appId: app.id,
        exe: app.exe,
        appVersion: win.version !== "" ? win.version : null,
        input: signatureOf(found),
        insert: "value",
        send,
        quietMs: Math.max(1500, opts.timing?.quietMs ?? DEFAULT_TIMING.quietMs),
        newChatShortcut: app.newChatShortcut ?? null,
        calibratedAt: Date.now(),
        verifiedAt: Date.now(),
        probeMs: Date.now() - readyAt,
        ...(opts.marker !== undefined ? { chat: chatMemory(opts.marker) } : {}),
      };
      return done("ready", "ready to type (checked in " + ((Date.now() - readyAt) / 1000).toFixed(1) + " s); the first prompt verifies sending", { profile });
    }
    const probeStart = Date.now();
    // In a new chat of Harness-Studio's the test message carries its marker, so the first prompt can go into the same chat.
    const learned = await converse(driver, win, opts.marker !== undefined ? opts.marker + "\n" + PROBE_PROMPT : PROBE_PROMPT, { ...(opts.signal !== undefined ? { signal: opts.signal } : {}), ...(opts.timing !== undefined ? { timing: opts.timing } : {}), newChatShortcut: null, onStage: record, ...(opts.keepBehind === true ? { keepBehind: true } : {}), ...(opts.onSent !== undefined ? { onSent: opts.onSent } : {}), ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}) });
    const ok = /\bPONG\b/i.test(learned.reply) && learned.reply.length <= 200;
    record({ stage: "verify", ok, detail: ok ? "the reply holds PONG" : "the app replied, but not with PONG: " + learned.reply.slice(0, 120), ms: 0 });
    if (!ok) return done("failed", "the probe did not round-trip: the app answered " + JSON.stringify(learned.reply.slice(0, 120)) + ". No profile was stored.", { reply: learned.reply });
    const now = Date.now();
    const profile: DesktopProfile = {
      appId: app.id,
      exe: app.exe,
      appVersion: win.version !== "" ? win.version : null,
      input: learned.input,
      insert: learned.insert,
      send: learned.send,
      quietMs: learned.quietMs,
      newChatShortcut: app.newChatShortcut ?? null,
      calibratedAt: now,
      verifiedAt: now,
      probeMs: now - probeStart,
      ...(opts.marker !== undefined ? { chat: chatMemory(opts.marker) } : {}),
    };
    return done("ready", "the probe round-tripped (" + learned.send.method + ", " + learned.insert + ")", { profile, reply: learned.reply });
  } catch (e) {
    const err = e instanceof DesktopRunError ? e : e instanceof DesktopDriverError ? new DesktopRunError(e.code, e.message) : new DesktopRunError("ERROR", (e as Error).message);
    record({ stage: "error", ok: false, detail: err.code + ": " + err.message, ms: 0 });
    if (err.code === "NOT_INSPECTABLE") return done("not-inspectable", err.message);
    if (err.code === "STOPPED") return done("stopped", "stopped");
    return done("failed", err.message, { code: err.code });
  }
}
