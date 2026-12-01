/**
 * Talking to a chat window, generically: `converse` sends one message and reads the reply, `calibrate` proves it with a
 * harmless probe and works out the profile. Both go only through the DesktopDriver; they never click anything found in a reply.
 */
import { copiedReply, fragmented } from "./reply-readers.js";
import { describeActivity, readActivity } from "./activity.js";
import { isCdpWindow } from "./cdp-driver.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type InsertMode, type UiaNode, type WindowSnapshot } from "./driver.js";
import { fenced } from "./file-reply.js";
import { chatMemory, newChatControl } from "./harness-chat.js";
import { chooseWindow, chromeNames, contentLines, extractReply, findInput, looksBusy, looksSent, looksSubmitting, matchInput, norm, refusalLine, sendButtons, signatureOf, type InputSignature } from "./heuristics.js";
import type { DesktopProfile } from "./profiles.js";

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

/** Reads a reply that UI Automation shows no text for (clipboard copy, OCR). `baseline` runs before the send; `read` while waiting for the reply. */
export interface AltReader {
  baseline(snap: WindowSnapshot): Promise<void>;
  read(snap: WindowSnapshot, prompt: string): Promise<{ text: string; via: "clipboard" | "ocr" } | null>;
  /** Clipboard or OCR returned text at least once: the window is readable that way. */
  readonly sawText: boolean;
}

const BUSY_TIMEOUT_FACTOR = 4;
/** How long a view without a message box is watched after a send before it counts as something covering the chat. */
const VIEW_CHANGE_MS = 30_000;
const PROGRESS_EVERY_MS = 15_000;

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
  /** Read the reply by clipboard copy or OCR when UI Automation shows no new text for `altAfterMs`. */
  altReader?: AltReader;
  /** How long UI Automation text gets before the other readers are tried (default: a third of the reply timeout, at most 8 s). */
  altAfterMs?: number;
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
  /** Which reading way produced the reply: UI Automation text, a clipboard copy or OCR. */
  readVia: "uia" | "clipboard" | "ocr";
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

/** Text only THE-VEL writes into a message box: its test message, or a prompt of its own. */
export function isOwnText(text: string): boolean {
  const t = norm(text);
  return t === norm(PROBE_PROMPT) || /^(Task: .{0,130}? )?(UNIVERSAL-HARNESS chat [0-9a-f]{4,}\b|\(This message comes from THE-VEL)/.test(t);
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
export async function readyWindow(driver: DesktopDriver, win: DesktopWindow, signal?: AbortSignal, wake?: () => Promise<unknown>): Promise<WindowSnapshot> {
  let snap: WindowSnapshot | null = null;
  // An app or DevTools page that has just been started shows its title or a loading frame: wait adaptively (up to ~60-90 s) instead of giving up after a few seconds.
  const maxAttempts = win.className === "Chrome_CDP" ? 90 : 75;
  const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "ListItem"]);
  const LOADING_REGEX = /\b(loading|connecting|starting up|please wait|setting up|launching|hang tight)\b/i;
  const RETRY_REGEX = /\b(retry|try again|reload|reconnect|keep trying)\b/i;
  const NETWORK_ERR_REGEX = /\b(internet|network|offline|trouble connecting|connection lost|no connection)\b/i;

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

    // If still in a loading state or only showing a splash screen, keep polling adaptively
    const stillLoading = lines.some((l) => LOADING_REGEX.test(l));
    if (!stillLoading && lines.length >= 3) {
      return snap;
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
  let refusedFront: DesktopRunError | null = kept ? new DesktopRunError("NEEDS_FRONT", "this app takes a message only with its window in front, and apps are kept in the background (set HARNESS_SHOW_APPS=1 to let it come forward)") : null;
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
  const occupiedWithOtherWork = existingLines.length > 3 && !existingLines.some(isOwnText);
  if (opts.newChatShortcut != null && opts.newChatShortcut !== "") {
    await stage("new chat", async () => {
      await guarded(driver.press(win, opts.newChatShortcut!));
      await sleep(1500, signal);
      snap = await guarded(driver.snapshot(win));
    }, () => "sent " + opts.newChatShortcut);
  } else if (occupiedWithOtherWork) {
    // App is already doing other work/session: find a New Chat control or press standard shortcut to isolate
    await stage("isolate session", async () => {
      const btn = newChatControl(snap.nodes, { hint: profile?.newChatButton });
      if (btn !== undefined) {
        await driver.invoke(win, snap.seq, btn.id, { background: true }).catch(() => undefined);
      } else {
        const fallbackShortcut = profile?.newChatShortcut ?? "ctrl+shift+o";
        await guarded(driver.press(win, fallbackShortcut)).catch(() => undefined);
      }
      await sleep(1500, signal);
      snap = await guarded(driver.snapshot(win));
    }, () => "started new chat session to isolate from prior work in the app");
  }

  let input = inputIn(snap.nodes, profile);
  if (input === null) {
    // If the window opened but the chatbox is still mounting or loading over slow internet/system load, wait adaptively up to 45s
    const inputUntil = Date.now() + 45_000;
    while (input === null && Date.now() < inputUntil) {
      checkStop(signal);
      await sleep(800, signal);
      snap = await guarded(driver.snapshot(win));
      input = inputIn(snap.nodes, profile);
    }
  }
  if (input === null) throw new DesktopRunError("NO_INPUT", "no message box found in the window: nothing was typed");
  const choice = findInput(snap.nodes);
  const signature: InputSignature = profile?.input ?? (choice !== null && choice.node.id === input.id ? signatureOf(choice) : { type: input.type, automationId: input.automationId, name: input.name, className: input.className, multiline: input.rect[3] - input.rect[1] >= 40 });
  await stage("input", async () => input, (n) => (n === null ? "" : n.type + (n.automationId !== "" ? " #" + n.automationId : "") + (n.name !== "" ? ' "' + n.name.slice(0, 40) + '"' : "")));

  // A message of THE-VEL's own that never left (an earlier run was stopped, or the app covered its box) is taken out first.
  const draftIn = input.id;
  const draft = await Promise.resolve().then(() => driver.readValue(snap.seq, draftIn)).catch(() => null);
  if (draft !== null && isOwnText(draft)) {
    await stage("own draft", async () => {
      await guarded(driver.clear(snap.seq, input!.id));
      snap = await guarded(driver.snapshot(win));
      input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
    }, () => "removed an earlier unsent message of THE-VEL's");
    if (input === null) throw new DesktopRunError("NO_INPUT", "the message box disappeared; nothing more was sent");
  }

  await opts.altReader?.baseline(snap).catch(() => undefined);
  const before = contentLines(snap.nodes);
  const promptKey = norm(prompt).slice(0, 30);
  const modes: Array<"value" | "paste"> = background ? ["value"] : profile?.insert === "paste" ? ["paste"] : profile?.insert === "value" ? ["value", "paste"] : ["value", "paste"];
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

    const ways: SendWay[] = [];
    const add = (w: SendWay) => { if (!ways.some((x) => sameWay(x, w))) ways.push(w); };
    if (!background) {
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
      }
      if (w >= ways.length) break;
      const way = ways[w]!;
      checkStop(signal);
      let target = input;
      const sendNow = async () => {
        if (way.method === "button") {
          snap = await guarded(driver.snapshot(win));
          target = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? target;
          const b = sendButtons(snap.nodes, target).find((x) => (way.button?.automationId !== "" && x.node.automationId === way.button?.automationId) || norm(x.node.name) === norm(way.button?.name ?? ""));
          if (b === undefined) throw new DesktopRunError("NO_SEND", "the send button is not there");
          await guarded(driver.invoke(win, snap.seq, b.node.id, background ? { background: true } : undefined));
        } else {
          await guarded(driver.press(win, way.method === "enter" ? "ENTER" : "CTRL+ENTER", { snapshot: snap.seq, id: input!.id }));
        }
      };
      const sent = await stage("send (" + way.method + (way.button !== undefined ? ': "' + way.button.name + '"' : "") + ")", async () => {
        await sendNow();
        const t0 = Date.now();
        // Some apps take seconds to open a conversation before the box empties: when the app shows it has the message, wait.
        let limit = 2500;
        while (Date.now() - t0 < limit) {
          await sleep(400, signal);
          if (limit === 2500 && Date.now() - t0 >= 1600) {
            snap = await guarded(driver.snapshot(win));
            input = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes) ?? input;
            if (looksSubmitting(snap.nodes)) limit = Math.min(SLOW_SEND_MS, timing.replyTimeoutMs);
          }
          // Read the box; if it has no readable value, read the conversation instead.
          let value: string | null = null;
          if (way.method !== "button") value = await guarded(driver.readValue(snap.seq, input!.id)).catch(() => null);
          if (value !== null && looksSent(promptKey, value, before, before)) return true;
          if (value === null || way.method === "button") {
            snap = await guarded(driver.snapshot(win));
            const again = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
            if (again !== null) input = again;
            const v2 = again === null ? null : await guarded(driver.readValue(snap.seq, again.id)).catch(() => null);
            if (looksSent(promptKey, v2, before, contentLines(snap.nodes))) return true;
          }
        }
        return false;
      }, (ok) => (ok ? "left the message box" : "the message is still in the box"));
      if (sent) {
        usedSend = way;
        break outer;
      }
      // Not sent: take the app's snapshot again for the next way.
      snap = await guarded(driver.snapshot(win));
      let still = inputIn(snap.nodes, profile) ?? matchInput(signature, snap.nodes);
      // Without the box no further key is pressed: an old control id would point at something else.
      if (still === null) {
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
      await guarded(driver.clear(snap.seq, box.id)).catch(() => false);
    }
    usedInsert = mode;
  }
  if (usedSend === null) throw stillBehind("no send control took the message") ?? new DesktopRunError("NO_SEND", "the message could not be sent (Enter, Ctrl+Enter and the send button were tried); it was removed from the message box");

  // Read until the new text has stopped changing.
  const started = Date.now();
  let last = "";
  let lastChange = Date.now();
  let maxGap = 0;
  let extracted = { text: "", lines: [] as string[], echoFound: false };
  let timedOut = false;
  let readVia: Learned["readVia"] = "uia";
  let lastAlt: { text: string; via: "clipboard" | "ocr" } | null = null;
  const altAfterMs = opts.altAfterMs ?? Math.min(8000, Math.floor(timing.replyTimeoutMs / 3));
  const quietMs = Math.max(profile?.quietMs ?? 0, timing.quietMs);
  // A model that is still visibly working (deep reasoning, research) gets far longer than one that went silent.
  const busyLimitMs = timing.replyTimeoutMs * BUSY_TIMEOUT_FACTOR;
  let said = "";
  let saidAt = started;
  /** The lines on screen that are code blocks. */
  let codes = new Set<string>();
  while (true) {
    await sleep(timing.pollMs, signal);
    const s = await guarded(driver.snapshot(win));
    const shown = contentLines(s.nodes);
    codes = new Set(contentLines(s.nodes.filter((n) => n.code === true)));
    extracted = extractReply(before, shown, prompt, chromeNames(s.nodes));
    // The app says it will not answer (a used-up limit): what else appeared is interface text, not an answer.
    // If the prompt's echo was found, only consider limit messages that appear AFTER the prompt's echo.
    const limitCandidates = extracted.echoFound
      ? extracted.lines
      : shown.filter((l) => !before.includes(l));
    const limit = refusalLine(limitCandidates);
    if (limit !== null) throw new DesktopRunError("LIMIT", "the app refused to answer: its window says \"" + limit.replace(/\s+/g, " ").slice(0, 160) + "\" (a limit or payment is needed; nothing more was sent)");
    readVia = "uia";
    if (extracted.text === "" && opts.altReader !== undefined && Date.now() - started >= altAfterMs) {
      // A throttled or failed read keeps what the last good one found (the screen readers are slow and are not asked on every poll).
      const alt: { text: string; via: "clipboard" | "ocr" } | null = (await opts.altReader.read(s, prompt).catch(() => null)) ?? lastAlt;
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
    if (last !== "" && Date.now() - lastChange >= quietMs && !looksBusy(s.nodes)) break;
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
  if (extracted.text === "") throw new DesktopRunError("NO_REPLY", "no reply appeared within " + Math.round(timing.replyTimeoutMs / 1000) + " s");
  if (readVia === "uia" && !timedOut && fragmented(extracted.lines)) {
    const copied = await copiedReply(driver, win, prompt, extracted.text).catch(() => null);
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
  newChatShortcut?: string | null;
}

export interface CalibrationResult {
  ok: boolean;
  /** not-running | not-inspectable | failed | stopped | ready */
  status: "ready" | "not-running" | "not-inspectable" | "failed" | "stopped" | "unsupported";
  reason: string;
  stages: Stage[];
  profile?: DesktopProfile;
  reply?: string;
  at: number;
}

/**
 * Connect: one harmless probe. Only a probe that comes back with PONG stores a profile.
 */
export async function calibrate(driver: DesktopDriver, app: CalibrationApp, opts: { signal?: AbortSignal; timing?: Partial<Timing>; pickWindow?: (ws: DesktopWindow[]) => DesktopWindow | null; onStage?: (s: Stage) => void; onProgress?: (line: string) => void; marker?: string; keepBehind?: boolean } = {}): Promise<CalibrationResult> {
  const stages: Stage[] = [];
  const record = (s: Stage) => { stages.push(s); opts.onStage?.(s); };
  const done = (status: CalibrationResult["status"], reason: string, extra: Partial<CalibrationResult> = {}): CalibrationResult => ({ ok: status === "ready", status, reason, stages, at: Date.now(), ...extra });
  const support = driver.supported();
  if (!support.ok) return done("unsupported", support.reason);
  try {
    const t0 = Date.now();
    const windows = await guarded(driver.listWindows({ exe: app.exe }));
    const win = (opts.pickWindow ?? chooseWindow)(windows);
    record({ stage: "find window", ok: win !== null, detail: win === null ? "no visible window of " + app.exe + " (is it running and signed in?)" : '"' + win.title.slice(0, 60) + '" (pid ' + win.pid + ")", ms: Date.now() - t0 });
    if (win === null) return done("not-running", "not running: no window of " + app.exe + " is open. Start the app and sign in, then press Connect again.");
    const probeStart = Date.now();
    // In a new chat of THE-VEL's the test message carries its marker, so the first prompt can go into the same chat.
    const learned = await converse(driver, win, opts.marker !== undefined ? opts.marker + "\n" + PROBE_PROMPT : PROBE_PROMPT, { ...(opts.signal !== undefined ? { signal: opts.signal } : {}), ...(opts.timing !== undefined ? { timing: opts.timing } : {}), newChatShortcut: null, onStage: record, ...(opts.keepBehind === true ? { keepBehind: true } : {}), ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}) });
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
    return done("failed", err.message);
  }
}
