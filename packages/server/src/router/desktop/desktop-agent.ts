/**
 * Desktop apps as models: the DESKTOP transport. A chatbot or desktop agent app is driven through the accessibility API
 * (driver.ts) as a plain thinker: Harness-Studio sends the same text-command prompt a CLI agent gets, reads the reply, and takes only
 * `<tool_call>` blocks from it. The app never touches a file; Harness-Studio's permission engine runs every command.
 *
 * Safety, all enforced here and in the driver (docs/engineering/DESKTOP_AGENTS.md):
 *  - desktop control is ALLOWED BY DEFAULT (owner decision: nobody is asked); the user can switch it off (Routing > Autopilot) or switch one app off, and then nothing is driven; it is only driven by Connect, a routed prompt that picked it, or the autopilot's connect step;
 *  - never at start-up, never from the CLI connection ladder (this module has no timers and starts nothing by itself);
 *  - the app that hosts Harness-Studio (its own process ancestors), terminals and browsers are refused;
 *  - an app that holds more than a chat (registry `chatOnly`, Claude Desktop) is used in its normal chat only, and only after the user switched it on;
 *  - one run at a time over the whole screen (there is one foreground window), a stop control, hard timeouts;
 *  - what the app writes is untrusted data.
 */
import { assertInChat, enterChat, leaveChat, type ChatOnly } from "./chat-only.js";
import { chooseMode, type Pick } from "./mode-choice.js";
import { listProcesses } from "./cdp-launch.js";import { isCdpWindow } from "./cdp-driver.js";
import { appsHidden } from "./hidden-launch.js";
import { keepingBehind } from "./stay-behind.js";
import { ensureOwnProject, namedProject, projectLabels } from "./own-project.js";
import { unblockApp } from "./app-assistant.js";
import { chatMemory, emptyChat, ensureHarnessChat, entryOf, newMarker, type ChatMemory } from "./harness-chat.js";
import { findPicker, makeControl, replacementModel } from "./desktop-control.js";
import { FILE_INSTRUCTIONS, parseFileBlocks, workspacePath } from "./file-reply.js";
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { followUpPrompt, lostItsStart, parseReply, textModePrompt } from "../cli-text.js";
import type { AppModel } from "../control.js";
import { calibrate, converse, DesktopRunError, isStartScreen, readyWindow, type CalibrationResult, type Learned, type Stage, type Timing } from "./calibrate.js";
import { DesktopDriverError, type DesktopDriver, type WindowSnapshot, type DesktopWindow } from "./driver.js";
import { norm, chooseWindow, contentLines, findInput, withoutEchoedCalls, looksBusy } from "./heuristics.js";
import { humanLikeAsk, type HumanLikeFailure, type HumanLikeMode, type HumanLikeResult } from "./human-like.js";
import { makeAltReader } from "./reply-readers.js";
import { inspectSnapshot, notRunningInspection, type DesktopInspection } from "./inspect.js";
import { checkAccessibilityWake } from "./a11y-wake.js";
import type { DesktopProfile, ProfileStore } from "./profiles.js";
import { APP_REGISTRY } from "../../desktop-scan.js";
import { isProgramOf, ownWindows } from "../../same-name.js";

/** What an app that refuses to answer is out of: only its pace ("too many requests"), or its allowance. */
export const limitKind = (said: string): "rate_limit" | "payment_required" => (/too many requests|rate[- ]?limit/i.test(said) ? "rate_limit" : "payment_required");

/** The data an app's registry entry may carry for this transport (app-registry.json `desktop`). Every field is optional. */
export interface RegistryDesktop {
  /** The program's file name when the scan's path is not it (a packaged app). */
  exe?: string;
  /** A shortcut that starts a new chat, only if it was checked on a real install. */
  newChatShortcut?: string;
  /** The program's UI framework when a person or a real-install check knows it (cookbook names: electron, webview2, qt, wpf, java, flutter ...). It wins over what the install folder's file names suggest (router/desktop/knowledge.ts). */
  framework?: string;
  /** The app holds more than a chat: only its normal chat is used, and it is never closed or restarted (router/desktop/chat-only.ts). */
  chatOnly?: ChatOnly;
  /** Off until the user switches this app on by itself; the text says what that means. */
  askFirst?: string;
  /** What the app can do by itself, as data: never assumed. */
  capabilities?: Partial<{ files: boolean; terminal: boolean; web: boolean; images: boolean; structuredTools: boolean; maxInputChars: number | null; persistentChat: boolean }>;
}

export interface DesktopAppInfo {
  id: string;
  name: string;
  exe: string | null;
  /** null: the scan has not run, so it is not known. */
  installed: boolean | null;
  running: boolean;
  desktop: RegistryDesktop;
  /** The program's full path when the scan found it (needed to start a debuggable instance). */
  path?: string | null;
}

/** How a desktop app is reached: the ease ranking's two desktop ways (router/connection-ease.ts). */
export type DesktopWayName = "electron-cdp" | "uia";

export type DesktopState = "unsupported" | "not-installed" | "ungranted" | "granted" | "calibrating" | "ready" | "running" | "not-running" | "not-inspectable" | "failed";

export interface DesktopAppView {
  id: string;
  name: string;
  exe: string | null;
  installed: boolean | null;
  running: boolean;
  allowed: boolean;
  state: DesktopState;
  /** One honest line for the UI. */
  statusText: string;
  /** What granting it lets Harness-Studio do. */
  grantText: string;
  platform: { supported: boolean; reason: string };
  profile: null | { insert: string; send: string; input: string; quietMs: number; calibratedAt: number; verifiedAt: number; appVersion: string | null; newChatShortcut: string | null; hasModelPicker: boolean };
  /** `code`: what kind of failure it was (a DesktopRunError's code). */
  lastConnect: null | { ok: boolean; status: string; reason: string; at: number; stages: Stage[]; code?: string };
  busy: boolean;
  /** The app's own model list as last read (read-only: nothing was clicked), or null when never read or the app has no picker. */
  models: null | { at: number; models: AppModel[] };
  /** Whether a control interface works: UNCONNECTABLE only after an inspection or a failed Connect proved there is none. Additive (not in the shared schema). */
  connectability: "CONNECTED" | "CONNECTABLE" | "NEEDS_CONSENT" | "NEEDS_ATTENTION" | "UNCONNECTABLE" | "UNKNOWN";
  /** The last read-only inspection of the app's window, or null when none was made. */
  inspection: DesktopInspection | null;
  /** The way the last Connect or routed prompt actually used, and why (null: not connected yet). Additive (not in the shared schema). */
  way: null | { way: DesktopWayName; reason: string; at: number };
}

/** The connectability a desktop state and the last inspection add up to. */
export function desktopConnectability(state: DesktopState, inspection: DesktopInspection | null): DesktopAppView["connectability"] {
  switch (state) {
    case "ready": case "running": return "CONNECTED";
    case "not-inspectable": case "not-installed": case "unsupported": return "UNCONNECTABLE";
    // "ungranted" only exists when the USER switched desktop control (or this app) off: it is never asked for again.
    case "ungranted": return inspection?.connectability === "UNCONNECTABLE" ? "UNCONNECTABLE" : "NEEDS_CONSENT";
    case "failed": return "NEEDS_ATTENTION";
    default: return inspection?.connectability ?? "UNKNOWN";
  }
}

export const GRANT_TEXT = "Types your prompt into the app, out of sight, and reads its answer from the app's window.";

/** Never driven: they are where the user types commands and browses, or they hold code, passwords or mail. */
const DENIED_EXES = new Set([
  // terminals, shells, remote shells
  "cmd", "powershell", "pwsh", "powershell_ise", "windowsterminal", "wt", "conhost", "openconsole", "bash", "mintty", "wsl", "wslhost", "alacritty", "wezterm-gui", "ssh", "putty", "winscp",
  // browsers and the web view host
  "chrome", "chromium", "msedge", "msedgewebview2", "firefox", "librewolf", "waterfox", "tor", "brave", "opera", "vivaldi", "arc", "iexplore",
  // the shell and administration tools, remote desktop
  "explorer", "taskmgr", "regedit", "mmc", "mstsc", "msrdc", "teamviewer", "anydesk",
  // editors and IDEs (each has a built-in terminal)
  "code", "code - insiders", "vscodium", "cursor", "windsurf", "antigravity ide", "zed", "kiro", "trae", "devenv", "idea64", "pycharm64", "webstorm64", "clion64", "goland64", "rider64", "phpstorm64", "rubymine64", "rustrover64", "datagrip64", "studio64",
  // password managers and mail
  "1password", "keepass", "keepassxc", "bitwarden", "lastpass", "dashlane", "outlook", "olk", "hxoutlook", "thunderbird",
]);
/** Claude in any spelling (claude, claude-code, Claude Desktop, AnthropicClaude) can host Harness-Studio: only the registry's own entry, switched on by the user, is driven. */
const DENIED_PATTERN = /^(anthropic)?claude([-_ .]|$)/;
const baseName = (exe: string) => exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
/** How often a running desktop job looks whether the user has switched desktop control (or the app) off meanwhile. */
const OFF_SWITCH_POLL_MS = 100;

/**
 * The driver with one more refusal: a window that shows a password field (a sign-in, a password manager, a key form) is left alone, so
 * the snapshot never reaches anything that would type. Programs a test explicitly allows (`unsafeAllowExes`) are exempt.
 */
function refusePasswordWindows(driver: DesktopDriver, exempt: ReadonlySet<string>, check: (win: DesktopWindow, snap: WindowSnapshot) => void, heldNow: (win: DesktopWindow) => boolean): DesktopDriver {
  // The last few looks: a key meant for a control of an earlier one goes to the same control of the look taken right before it.
  const looks: WindowSnapshot[] = [];
  const keep = (snap: WindowSnapshot): void => { looks.push(snap); if (looks.length > 6) looks.shift(); };
  return new Proxy(driver, {
    get(target, prop) {
      if (prop === "snapshot") {
        return async (...args: Parameters<DesktopDriver["snapshot"]>) => {
          const snap = await target.snapshot(...args);
          if (snap.passwordField === true && !exempt.has(baseName(args[0].exePath))) throw new DesktopRunError("REFUSED", "refused: the window of " + args[0].exePath.replace(/^.*[\\/]/, "") + " shows a password field; Harness-Studio does not type into such a window");
          check(args[0], snap);
          if (heldNow(args[0])) keep(snap);
          return snap;
        };
      }
      // A key goes to whatever has the focus, so the window is looked at right before it (a control pressed by id needs a fresh look anyway).
      if (prop === "press") {
        return async (...args: Parameters<DesktopDriver["press"]>) => {
          const [win, keys, focus] = args;
          if (!heldNow(win)) return target.press(...args);
          const now = await target.snapshot(win);
          check(win, now);
          const was = focus === undefined ? undefined : looks.find((l) => l.seq === focus.snapshot)?.nodes.find((n) => n.id === focus.id);
          keep(now);
          if (focus === undefined) return target.press(win, keys);
          // The new look makes the old one's controls unusable. The control must be there once, or nothing is pressed.
          const same = was === undefined ? [] : now.nodes.filter((n) => n.type === was.type && n.automationId === was.automationId && n.name === was.name && n.className === was.className);
          if (same.length !== 1) throw new DesktopRunError("NO_INPUT", "the message box changed right before a key was pressed; nothing was pressed");
          return target.press(win, keys, { snapshot: now.seq, id: same[0]!.id });
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export interface DesktopManagerOptions {
  driver: DesktopDriver;
  /**
   * Whether a prompt may open and connect an installed app that is closed or not connected yet (automatic connections). Off: only
   * apps already connected are offered, and nothing is started for a prompt.
   */
  onDemand?: () => boolean;
  /** How long a started app gets to show its window. */
  openWaitMs?: number;
  /** Getting past an app's own screens (app-assistant.ts): the project folder to give it, and the brain's choice between buttons. */
  assist?: { folder: (appId: string) => string; choose?: (goal: string, options: string[]) => Promise<number | null>; pick?: Pick; loadMs?: number; settleMs?: number };
  profiles: ProfileStore;
  grants: { allowed(appId: string): boolean; set(appId: string, on: boolean): void; consent?(): boolean; setConsent?(on: boolean): void; restart?(): boolean };
  apps: () => DesktopAppInfo[];
  /** The processes above Harness-Studio's server, itself first. Default: asked from the driver, once. */
  hostChain?: () => Promise<Array<{ pid: number; exe: string }>>;
  /** Programs a test may drive although they are browsers or the like (the fixture chatbot runs in Edge). Never set in the app. */
  unsafeAllowExes?: string[];
  timing?: Partial<Timing>;
  pickWindow?: (ws: DesktopWindow[]) => DesktopWindow | null;
  /**
   * Starts ANOTHER instance of a program with a DevTools port (never touches a running copy). Only used by Connect, after the refusals,
   * for an allowed app whose window cannot be read any other way. Absent: nothing is ever started.
   */
  launcher?: (app: DesktopAppInfo) => Promise<{ ok: boolean; status: string; reason: string; pid?: number }>;
  /**
   * Closes an instance this run started once its answer is in (default: the real launcher, which asks the program to close).
   * Absent: nothing is closed, so a test's own driver never touches a process.
   */
  closeStarted?: (pid: number) => void;
  /** Told which process shows the window of an app this run started, so it never outlives the harness. */
  ownPid?: (pid: number, exePath: string) => void;
  /** How long an app that was just started may show its start picture. */
  startScreenMs?: number;
  /** How long an app this run started stays open after its last answer (default: closed at once). */
  keepWarmMs?: number;
}

export interface DesktopRunOptions {
  /** Start a new chat first, only if the profile (or the registry) has the app's new-chat shortcut. */
  newChat?: boolean;
  /** Somebody asked for this very app: tried even if it failed a moment ago (routing by itself leaves it alone then). */
  named?: boolean;
  /** The universal last resort: no calibrated profile is needed; the window is operated like a person (human-like.ts) and the way used is recorded. */
  humanLike?: boolean;
  /** A model of the app's picker (its exact name there) to answer this prompt, and an effort level; chosen and verified before sending. */
  model?: string;
  effort?: string;
  /**
   * The user let this app change files itself (the direct-edit permission). Honoured only for an app whose registry entry says it can
   * (`desktop.capabilities.files`): a chat app cannot, and is never asked to. The caller judges the result by the real changes on disk.
   */
  mayAct?: boolean;
  cwd?: string;
  /** The conversation this prompt belongs to: another one gets a chat of its own, and a later step of the same one sends only what is new. */
  conversation?: string;
  /** Send everything again, not only what is new. */
  whole?: boolean;
  /** The user's project the prompt is for: each has one chat per app, used again by every session of it. */
  project?: string;
}

/** The directory a prompt may name when the app is allowed to change files itself. */
export interface DesktopActing {
  cwd: string | null;
}

const offersWrite = (req: HarnessModelRequest): boolean => (req.tools ?? []).some((t) => t.name === "Write");

/**
 * The prompt for a desktop app: the text-command prompt, plus how to make the commands survive a chat's markdown. An app that may not
 * change files itself (every chat app, and any app without that permission) is told to give files in its reply instead; Harness-Studio writes them.
 */
export function desktopPrompt(req: HarnessModelRequest, acting: DesktopActing | null = null): string {
  return [
    "(This message comes from Harness-Studio, a coding harness, through your chat window. Answer only with the reply it asks for.)",
    "Put every command inside a fenced code block, so the chat shows it exactly as written.",
    ...(acting !== null
      ? [acting.cwd !== null ? "You may create and change files yourself, only inside this folder: " + acting.cwd : "You may create and change files yourself, only inside the project folder."]
      : offersWrite(req) ? [FILE_INSTRUCTIONS] : []),
    "",
    textModePrompt(req, false, acting !== null, null, true),
  ].join("\n");
}

/** The commands in an app's reply: its named files become Write commands (unless it wrote them itself), then its `<tool_call>` blocks. */
export function desktopReply(reply: string, prompt: string, req: HarnessModelRequest, acting = false): { text: string; calls: Array<{ name: string; args: unknown }> } {
  const blocks = !acting && offersWrite(req) ? parseFileBlocks(reply) : { files: [], rest: reply };
  // Only `<tool_call>` blocks in Harness-Studio's own protocol are read from the rest, and never one that is just the prompt's own example echoed back.
  const { text, calls } = parseReply(withoutEchoedCalls(blocks.rest, prompt));
  const sent = new Set(calls.flatMap((c) => (c.name === "Write" ? [workspacePath(String((c.args as { file_path?: unknown }).file_path ?? ""))] : [])));
  const files = blocks.files.filter((f) => !sent.has(f.path)).map((f) => ({ name: "Write", args: { file_path: f.path, content: f.content } }));
  return { text, calls: [...files, ...calls] };
}

/** An app that is being worked on is never silent for longer than this. */
const HEARTBEAT_MS = 15_000;

/** The lines a running job collects, passed on as they arrive (with a heartbeat when there is none), until the job is over. */
async function* relay(job: Promise<unknown>, lines: string[], name: string, heartbeat: () => string, everyMs = HEARTBEAT_MS): AsyncGenerator<ProviderEvent> {
  let settled = false;
  const over = job.then(() => undefined, () => undefined).then(() => void (settled = true));
  let saidAt = Date.now();
  for (;;) {
    if (!settled) await Promise.race([over, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    if (lines.length === 0 && !settled && Date.now() - saidAt >= everyMs) lines.push(heartbeat());
    for (const line of lines.splice(0)) {
      saidAt = Date.now();
      yield { type: "thinking-delta", text: name + ": " + line + "\n" };
    }
    if (settled) return;
  }
}

/** How long a failed app is left alone before a prompt may open it again, and how long a started app gets to show its window. */
const ON_DEMAND_RETRY_MS = 15 * 60_000;
/** An app whose window could not be read costs minutes to try: left alone much longer. */
const UNREADABLE_RETRY_MS = 6 * 60 * 60_000;
const OPEN_WAIT_MS = 20_000;
/** How long a model the app could not use is passed over, and how many others are tried for one message. */
const BAD_MODEL_MS = 24 * 60 * 60_000;
const MODEL_TRIES = 3;
/** A small question that takes longer than this is the model's doing, not the app's. */
const SLOW_MODEL_MS = 45_000;
/** A slow model may only have had a slow moment, and changing models costs seconds in each new chat: passed over for this long only. */
const SLOW_MODEL_REST_MS = 30 * 60_000;
/** Whether this wait says something about the model: a long task takes long with any, and so does the first answer of an app just opened. */
export const modelWasSlow = (w: { ms: number; asked: number; answered: number | null; warm: boolean }): boolean =>
  w.warm && w.ms >= SLOW_MODEL_MS && (w.answered === null || (w.asked < 4_000 && w.answered < 1_000));
/** An app's own notice of a model change, which its window shows among the lines of the answer. */
export const withoutSwitchNotice = (reply: string): string => reply.replace(/^\s*(?:switched to|now using|model (?:changed|switched|set) to)[^\n]{2,60}\n+(?=\s*\S)/i, "");
/** How long a start picture is waited out. */
const START_SCREEN_MS = 40_000;
/**
 * How long a prompt spends connecting an app that had no profile: one attempt, then the next candidate answers. Longer than a slow first
 * start takes (the wait for a developer port, then the ordinary start, then its window): a shorter time never let such an app connect.
 */
const CONNECT_FOR_PROMPT_MS = 110_000;
/** How long the "is it already running" answer is kept, so one prompt does not probe twice. */
const OPEN_CACHE_MS = 5000;
/** How long a copy that was already running (no window) gets to show one after another start: quickly passed over. */
const ALREADY_RUNNING_WINDOW_MS = 10_000;
/** How often a prompt that is queued behind another app run says it is waiting. */
const QUEUE_NOTICE_MS = 20_000;

/** Projects whose chat is remembered per app. */
const MAX_CHATS = 40;
/** Said when a chat that holds earlier work gets something else to do. */
const NEW_TASK = "This is a new task in the same project. Everything above in this chat is finished: do not go on with it.";
/** What an app says when a chat can take no more. */
const CHAT_FULL = /(conversation|chat|session|thread|context)\b.{0,60}\b(too long|maximum|max(imum)? length|length limit|is full|limit reached)|(start|open|create) a new (chat|conversation|session|thread) to continue/i;

export class DesktopManager {
  private readonly lastConnect = new Map<string, NonNullable<DesktopAppView["lastConnect"]>>();
  /** Which apps were running at the last look (visibleApps), kept for a few seconds. */
  private openCache: { at: number; ids: Set<string> } | null = null;
  private readonly calibrating = new Set<string>();
  private active: { id: string } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly controllers = new Set<{ id: string; ctl: AbortController }>();
  private chainCache: Promise<Array<{ pid: number; exe: string }>> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly inspections = new Map<string, DesktopInspection>();
  private readonly ways = new Map<string, NonNullable<DesktopAppView["way"]>>();

  private readonly o: DesktopManagerOptions;
  /** Windows being worked in that are used in their normal chat only: every look checks they still show it. */
  private readonly held = new Map<number, { rule: ChatOnly; name: string }>();

  constructor(options: DesktopManagerOptions) {
    // The real driver (it comes with the app assistant), with apps kept in the background: one that raises itself is put back.
    const driver = options.assist !== undefined && appsHidden() ? keepingBehind(options.driver) : options.driver;
    this.o = { ...options, driver: refusePasswordWindows(driver, new Set((options.unsafeAllowExes ?? []).map(baseName)), (win, snap) => {
      const held = this.held.get(win.hwnd);
      if (held !== undefined) assertInChat(snap.nodes, held.rule, held.name);
    }, (win) => this.held.has(win.hwnd)) };
  }

  get driver(): DesktopDriver {
    return this.o.driver;
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  app(id: string): DesktopAppInfo | undefined {
    return this.o.apps().find((a) => a.id === id);
  }

  /** Whether the chat on screen is still answering an earlier request. */
  private async busyChat(win: DesktopWindow): Promise<boolean> {
    return this.o.driver.snapshot(win).then((s) => looksBusy(s.nodes), () => false);
  }

  allowed(id: string): boolean {
    // A window of a program that is no AI app (operate.ts) has no switch of its own: the general one counts.
    if (id.startsWith("window:")) return this.consent;
    return this.o.grants.allowed(id);
  }

  /** Whether this window is to be used without ever bringing it forward (the user's wish; a DevTools page never has to). */
  private keptBehind(win: DesktopWindow): boolean {
    return this.o.assist !== undefined && appsHidden() && !isCdpWindow(win);
  }

  /** The harness's own folder for this app, where it is given one (null: a test's driver). */
  ownFolder(id: string): string | null {
    return this.o.assist?.folder(id) ?? null;
  }

  /** Chats kept per app: the projects used longest ago are forgotten first. */
  private keepChat(id: string, project: string, chat: ChatMemory): Partial<DesktopProfile> {
    const { [project]: _old, ...others } = this.o.profiles.get(id)?.chats ?? {};
    return { chat, chats: Object.fromEntries([...Object.entries(others).slice(-(MAX_CHATS - 1)), [project, chat]]) };
  }

  /** Waits for the harness's own chat to finish an earlier answer; false when it still has not. */
  private async waitFree(win: DesktopWindow, signal: AbortSignal, say: (line: string) => void): Promise<boolean> {
    const step = this.o.timing?.settleMs ?? 1500;
    for (let i = 0; i < 40; i++) {
      if (signal.aborted) throw new DesktopRunError("STOPPED", "stopped");
      if (!(await this.busyChat(win))) return true;
      if (i === 0) say("waiting for the chat to finish its earlier answer");
      await new Promise<void>((r) => setTimeout(r, step));
    }
    return false;
  }

  /** Whether the app works on files itself, so the folder it is in matters. */
  private worksOnFiles(id: string): boolean {
    return this.app(id)?.desktop.capabilities?.files === true;
  }

  /**
   * An app that shows a project by its message box is moved to `folder` (own-project.ts) before anything is typed; when it
   * cannot be moved nothing is sent, so a prompt never runs in one of the user's projects.
   */
  private async keepOwnProject(id: string, win: DesktopWindow, folder: string | null, signal: AbortSignal, onStep: (line: string) => void): Promise<boolean> {
    if (folder === null) return false;
    // A plain chat app shows no project; one that names a project by its message box works in it, whatever is known about the app.
    if (!this.worksOnFiles(id) && !(await this.o.driver.snapshot(win).then((v) => projectLabels(v.nodes).some((n) => namedProject(n.name) !== null), () => false))) return false;
    const native = (this.o.driver as { uia?: DesktopDriver }).uia ?? this.o.driver;
    const waits = this.o.assist?.settleMs !== undefined ? { settleMs: this.o.assist.settleMs, dialogMs: this.o.assist.loadMs ?? 15_000 } : {};
    const r = await this.guard(ensureOwnProject(this.o.driver, win, folder, { native, signal, onStep, ...waits }));
    if (r.state === "refused") throw new DesktopRunError("OTHER_PROJECT", (this.app(id)?.name ?? id) + " is working in " + (r.shown ?? "another folder") + " and could not be moved to " + folder + "; nothing was sent (open that folder in the app and try again)");
    return r.state === "switched";
  }

  /** The user's grant. Turning it off also stops anything running on that app and forgets nothing else. */
  setAllowed(id: string, on: boolean): void {
    if (this.app(id) === undefined) throw new Error("Not a desktop app Harness-Studio knows: " + id);
    this.o.grants.set(id, on);
    if (!on) this.stop(id);
    this.changed();
  }

  /** The global "Allow desktop control" switch (router setting `desktopConsent`, ON by default). */
  get consent(): boolean {
    return this.o.grants.consent?.() ?? true;
  }

  setConsent(on: boolean): void {
    this.o.grants.setConsent?.(on);
    if (!on) for (const e of [...this.controllers]) e.ctl.abort();
    this.changed();
  }

  profile(id: string): DesktopProfile | null {
    return this.o.profiles.get(id);
  }

  /** Whether the router may offer this app as a candidate: granted, calibrated, and the platform has a driver. Starts nothing. */
  isReady(id: string, named = false): boolean {
    return this.o.driver.supported().ok && this.allowed(id) && this.o.profiles.get(id) !== null && this.app(id) !== undefined && this.app(id)!.installed !== false && (named || !this.resting(id));
  }

  /**
   * An app whose last run failed (closed though it has a profile, a sign-in wall, a window nothing can read) is left
   * alone for a while, so a prompt does not spend its first half minute opening it again. Stop and a fresh success clear it.
   */
  private resting(id: string): boolean {
    const last = this.lastConnect.get(id);
    if (last === undefined || last.ok || last.status === "stopped") return false;
    return Date.now() - last.at < (last.status === "not-inspectable" ? UNREADABLE_RETRY_MS : ON_DEMAND_RETRY_MS);
  }

  /** The apps the router may offer right now (granted and connected). Starts nothing. */
  readyApps(): Array<{ id: string; name: string; way?: DesktopWayName; models?: AppModel[] }> {
    return this.o.apps().filter((a) => this.isReady(a.id)).map((a) => {
      const way = this.ways.get(a.id)?.way ?? this.o.profiles.get(a.id)?.way;
      const models = this.modelsOf(a.id);
      return { id: a.id, name: a.name, ...(way !== undefined ? { way } : {}), ...(models.length > 0 ? { models } : {}) };
    });
  }

  /**
   * Which of the desktop apps are already running right now. A prompt that can pick an open app must not start and wait
   * for a closed one, and a window listing (behind a Windows PowerShell compile) costs seconds on a cold process: the
   * process list is read instead (cached for two seconds), so the answer is a few hundred milliseconds and nothing is
   * started or driven. Kept for a few seconds: the same prompt ranks once, and the next one re-probes.
   */
  async visibleApps(): Promise<Set<string>> {
    if (this.openCache !== null && Date.now() - this.openCache.at < OPEN_CACHE_MS) return this.openCache.ids;
    const procs = await listProcesses().catch(() => []);
    const running = new Set(procs.map((p) => baseName(p.path ?? p.name)));
    const paths = procs.flatMap((p) => (p.path !== undefined ? [p.path] : []));
    const out = new Set<string>();
    for (const a of this.o.apps()) {
      const exe = baseName(a.exe ?? a.desktop.exe ?? "");
      const own = this.pathIfShared(a.id);
      if (exe !== "" && running.has(exe) && (own === undefined || paths.some((p) => isProgramOf(p, own)))) out.add(a.id);
    }
    this.openCache = { at: Date.now(), ids: out };
    return out;
  }

  /** Whether a prompt may open this app and connect it now. Starts nothing. */
  isOpenable(id: string, named = false): boolean {
    const app = this.app(id);
    if (this.o.onDemand?.() !== true || app === undefined || app.installed !== true || !this.allowed(id) || !this.o.driver.supported().ok) return false;
    if (this.o.profiles.get(id) !== null) return false;
    const exe = baseName(app.exe ?? app.desktop.exe ?? "");
    if (exe !== "" && this.deniedProgram(id, exe)) return false;
    // A closed app has to be startable.
    if (!app.running && (this.o.launcher === undefined || app.path == null)) return false;
    // One that just failed (signed out, no message box...) is left alone for a while, so prompts don't keep opening it.
    return named || !this.resting(id);
  }

  /** Every app the user can choose by name: connected, or installed and opened when it is used. One that failed a moment ago is among them. */
  choosableApps(): Array<{ id: string; name: string; connected: boolean }> {
    return this.o.apps().flatMap((a) => {
      const connected = this.isReady(a.id, true);
      return connected || this.isOpenable(a.id, true) ? [{ id: a.id, name: a.name, connected }] : [];
    });
  }

  /** Installed apps the router may open and connect when a prompt needs them. */
  openableApps(): Array<{ id: string; name: string }> {
    return this.o.apps().filter((a) => this.isOpenable(a.id)).map((a) => ({ id: a.id, name: a.name }));
  }

  /** After a start: waits until the app shows a window (an app opens its debugging port before its window). */
  private async waitForWindow(id: string, signal: AbortSignal, capMs?: number): Promise<{ win: DesktopWindow; exe: string }> {
    const budget = this.o.openWaitMs ?? OPEN_WAIT_MS;
    const deadline = Date.now() + (capMs !== undefined ? Math.min(budget, capMs) : budget);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.windowFor(id);
      } catch (e) {
        if (!(e instanceof DesktopRunError) || e.code !== "NOT_RUNNING" || Date.now() >= deadline || signal.aborted) throw e;
      }
      const delayMs = attempt < 10 ? 200 : 400;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }

  /** The app's window; a closed app is started first (the same refusals apply before anything is started). */
  private async openWindow(id: string, signal: AbortSignal): Promise<{ win: DesktopWindow; exe: string }> {
    clearTimeout(this.warm.get(id));
    this.warm.delete(id);
    try {
      return await this.windowFor(id);
    } catch (e) {
      const app = this.app(id);
      if (!(e instanceof DesktopRunError) || e.code !== "NOT_RUNNING" || this.o.launcher === undefined || app === undefined) throw e;
      // A copy is already running but shows no window (a background helper, or one left in the tray): clicking its
      // icon again rarely produces a window in the next second, so it is passed over quickly and the next app
      // answers. A copy that was not running gets the full budget its start-up needs.
      const wasRunning = app.running === true;
      const l = await this.o.launcher(app);
      if (!l.ok) throw new DesktopRunError("NOT_RUNNING", e.message + " (starting it failed: " + l.reason + ")");
      const found = await this.waitForWindow(id, signal, wasRunning ? ALREADY_RUNNING_WINDOW_MS : undefined).catch((e2: unknown) => {
        // Started for nothing: it is not left running where nobody sees it.
        if (!wasRunning && l.pid !== undefined && this.chatOnly(id) === undefined) this.o.closeStarted?.(l.pid);
        throw e2;
      });
      const real = await this.pastStartScreen(id, found, signal);
      this.noteStarted(id, real.win);
      return real;
    }
  }

  /**
   * The apps this run started (they were not running before). They are closed again when the run is over, the way the user asked
   * ("open app, type prompt, use answer, close"); an app that was already open is never closed.
   */
  private readonly startedForUse = new Map<string, { pid: number }>();
  /** Apps that gave an answer since the harness opened them. */
  private readonly answeredSinceOpen = new Set<string>();
  /** The conversation each app has in its open chat, and the messages of it that were sent there. */
  private readonly inChat = new Map<string, { conversation: string; messages: string[] }>();
  /** Apps kept open, out of sight, for the next step of the same work: starting one takes far longer than asking it. */
  private readonly warm = new Map<string, NodeJS.Timeout>();

  private noteStarted(id: string, win: DesktopWindow): void {
    // A chat-only app is the user's own even when a prompt opened it: work may have been started in it meanwhile.
    if (win.pid <= 0 || this.chatOnly(id) !== undefined) return;
    this.startedForUse.set(id, { pid: win.pid });
    // A starter program hands over to a second one and ends: the one with the window is the one to end with the harness.
    this.o.ownPid?.(win.pid, this.app(id)?.path ?? this.app(id)?.exe ?? "");
  }

  /** An app this run started and that answered: it is closed once nothing has asked it for a while (at once without `keepWarmMs`). */
  private closeWhenIdle(id: string): string | null {
    const ms = this.o.keepWarmMs ?? 0;
    if (ms <= 0) return this.closeIfStarted(id);
    if (!this.startedForUse.has(id)) return null;
    clearTimeout(this.warm.get(id));
    const timer = setTimeout(() => {
      this.warm.delete(id);
      this.closeIfStarted(id);
    }, ms);
    timer.unref();
    this.warm.set(id, timer);
    return null;
  }

  /** Run now is done with this app: one it opened for the test message closes after a while, unless a prompt uses it first. */
  release(id: string): void {
    this.closeWhenIdle(id);
  }

  /** Closes an app this run started (never one the user had open) and says its name when it did. */
  private closeIfStarted(id: string): string | null {
    clearTimeout(this.warm.get(id));
    this.warm.delete(id);
    const started = this.startedForUse.get(id);
    if (started === undefined) return null;
    // An app whose free allowance is counted in minutes (Freebuff's hourly sessions) is left open: its block
    // has already started, so closing it would throw away the rest of the hour and the next prompt would pay again.
    const entry = APP_REGISTRY.find((a) => a.id === id || a.cli === id);
    if (entry?.quotaWindow !== undefined) return null;
    this.startedForUse.delete(id);
    this.answeredSinceOpen.delete(id);
    const close = this.o.closeStarted;
    if (close === undefined) return null;
    close(started.pid);
    return this.app(id)?.name ?? id;
  }

  removeProfile(id: string): boolean {
    const had = this.o.profiles.remove(id);
    this.lastConnect.delete(id);
    this.changed();
    return had;
  }

  view(): DesktopAppView[] {
    const support = this.o.driver.supported();
    return this.o.apps().map((a) => this.viewOf(a, support));
  }

  private viewOf(a: DesktopAppInfo, support: ReturnType<DesktopDriver["supported"]>): DesktopAppView {
    const allowed = this.allowed(a.id);
    const profile = this.o.profiles.get(a.id);
    const last = this.lastConnect.get(a.id) ?? null;
    let state: DesktopState;
    if (!support.ok) state = "unsupported";
    else if (a.installed === false) state = "not-installed";
    else if (!allowed) state = "ungranted";
    else if (this.calibrating.has(a.id)) state = "calibrating";
    else if (this.active?.id === a.id) state = "running";
    else if (last !== null && !last.ok && last.status === "not-inspectable") state = "not-inspectable";
    else if (profile !== null) state = last !== null && !last.ok && last.status === "not-running" ? "not-running" : "ready";
    else if (last !== null && !last.ok && last.status === "not-running") state = "not-running";
    else if (last !== null && !last.ok && last.status !== "stopped") state = "failed";
    else state = "granted";
    const text: Record<DesktopState, string> = {
      unsupported: "unsupported on this platform" + (!support.ok ? ": " + support.reason : ""),
      "not-installed": "not installed on this computer",
      ungranted: a.desktop.askFirst !== undefined ? "switched off. When on: " + a.desktop.askFirst : "switched off by you (Allow desktop control, or this app): Harness-Studio will not touch it",
      granted: "allowed, not connected yet: Connect (or the autopilot) tests it with one harmless message",
      calibrating: "connecting: sending one test message…",
      ready: "ready (desktop): the router can use it" + (a.running ? "" : " (start the app first)"),
      running: "working on a prompt now",
      "not-running": "not running: " + (last?.reason ?? "start the app and sign in"),
      "not-inspectable": "not inspectable: " + (last?.reason ?? "its content is invisible to UI Automation"),
      failed: "failed: " + (last?.reason ?? "unknown"),
    };
    return {
      id: a.id,
      name: a.name,
      exe: a.exe ?? profile?.exe ?? null,
      installed: a.installed,
      running: a.running,
      allowed,
      state,
      statusText: text[state],
      grantText: GRANT_TEXT,
      platform: support.ok ? { supported: true, reason: "" } : { supported: false, reason: support.reason },
      profile: profile === null ? null : { insert: profile.insert, send: profile.send.method + (profile.send.button !== undefined ? ' "' + profile.send.button.name + '"' : ""), input: profile.input.type + (profile.input.automationId !== "" ? " #" + profile.input.automationId : "") + (profile.input.name !== "" ? ' "' + profile.input.name.slice(0, 40) + '"' : ""), quietMs: profile.quietMs, calibratedAt: profile.calibratedAt, verifiedAt: profile.verifiedAt, appVersion: profile.appVersion, newChatShortcut: profile.newChatShortcut, hasModelPicker: profile.modelPicker !== undefined },
      lastConnect: last,
      busy: this.active?.id === a.id,
      models: this.modelLists.get(a.id) ?? null,
      connectability: desktopConnectability(state, this.inspections.get(a.id) ?? null),
      inspection: this.inspections.get(a.id) ?? null,
      way: this.ways.get(a.id) ?? null,
    };
  }

  /** Notes which way a window was reached by (the hybrid driver says; any other driver is UI Automation). */
  private noteWay(id: string, win: DesktopWindow): DesktopWayName {
    const d = this.o.driver as { wayOf?: (w: DesktopWindow) => DesktopWayName };
    const way = d.wayOf?.(win) ?? "uia";
    const reason = way === "electron-cdp" ? "the app has a DevTools port: the DOM is read and typed into directly (easier and steadier than UI Automation)" : "no DevTools port is open for this app, so its window is driven through Windows UI Automation (the fallback way)";
    const cur = this.ways.get(id);
    if (cur === undefined || cur.way !== way) { this.ways.set(id, { way, reason, at: Date.now() }); this.changed(); }
    return way;
  }

  // ---------- the one lock ----------

  /** One run at a time on the whole screen; the next waits. Stop aborts a run and everything queued for the app. */
  private exclusive<T>(id: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>, onWait?: (line: string) => void): Promise<T> {
    const ctl = new AbortController();
    const entry = { id, ctl };
    this.controllers.add(entry);
    if (signal !== undefined) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener("abort", () => ctl.abort(), { once: true });
    }
    // A prompt that arrives while another app is being driven waits here. The wait is never silent: without a
    // line of its own the screen shows "no steps yet" for minutes and the turn looks broken.
    let queued: ReturnType<typeof setInterval> | null = null;
    let started = false;
    const sayWaiting = () => {
      const other = this.active;
      if (started || other === null) return;
      onWait?.("waiting for " + (this.app(other.id)?.name ?? other.id) + "'s run to finish first\u2026");
    };
    if (onWait !== undefined) {
      sayWaiting();
      queued = setInterval(sayWaiting, QUEUE_NOTICE_MS);
      queued.unref();
    }
    const run = async (): Promise<T> => {
      started = true;
      if (queued !== null) clearInterval(queued);
      try {
        if (ctl.signal.aborted) throw new DesktopRunError("STOPPED", "stopped");
        // A job that waited in the queue must not start after the user switched desktop control (or this app) off.
        if (!this.allowed(id)) throw new DesktopRunError("NOT_ALLOWED", id + " is switched off; nothing was done");
        this.active = { id };
        this.changed();
        const onAbort = () => this.o.driver.abort();
        ctl.signal.addEventListener("abort", onAbort, { once: true });
        // The switch also stops a running job, whichever route flipped it.
        const watch = setInterval(() => { if (!this.allowed(id)) ctl.abort(); }, OFF_SWITCH_POLL_MS);
        watch.unref();
        try {
          return await work(ctl.signal);
        } finally {
          clearInterval(watch);
          ctl.signal.removeEventListener("abort", onAbort);
        }
      } finally {
        this.active = null;
        this.controllers.delete(entry);
        this.changed();
      }
    };
    const p = this.tail.then(run, run);
    this.tail = p.then(() => undefined, () => undefined);
    return p;
  }

  /** The stop control: aborts the run on this app (and any waiting behind it) and frees the driver. */
  stop(id: string): boolean {
    let any = false;
    for (const e of [...this.controllers]) {
      if (e.id !== id) continue;
      any = true;
      e.ctl.abort();
    }
    return any;
  }

  // ---------- refusals ----------

  private async chain(): Promise<Array<{ pid: number; exe: string }>> {
    if (this.chainCache === null) {
      this.chainCache = (this.o.hostChain ?? (() => this.o.driver.ancestors(process.pid)))().catch((e: unknown) => {
        this.chainCache = null;
        throw e;
      });
    }
    return this.chainCache;
  }

  /** Programs that are never driven. The one exception is the registry's own chat-only app, which `allowed` says the user switched on. */
  private deniedProgram(id: string, base: string): boolean {
    if ((this.o.unsafeAllowExes ?? []).map(baseName).includes(base)) return false;
    if (DENIED_EXES.has(base)) return true;
    return DENIED_PATTERN.test(base) && !(this.chatOnly(id) !== undefined && this.allowed(id));
  }

  /** The rule of an app that is used in its normal chat only, or undefined. */
  chatOnly(id: string): ChatOnly | undefined {
    return this.app(id)?.desktop.chatOnly;
  }

  /**
   * Work in the app's window. One that is used in its normal chat only is brought there first, looked at on every step while the work
   * lasts, and put back where the user had it; while the user is in that window nothing is done.
   */
  private async inItsChat<T>(id: string, win: DesktopWindow, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const rule = this.chatOnly(id);
    if (rule === undefined) return work();
    const name = this.app(id)?.name ?? id;
    const front = await this.guard(this.o.driver.foregroundInfo());
    if (front.hwnd === win.hwnd || front.pid === win.pid) throw new DesktopRunError("IN_USE", "you are using " + name + " right now, so Harness-Studio leaves it alone; nothing was sent (put another window in front and try again)");
    const lifted = this.keptBehind(win) && (await (this.o.driver.lift?.(win, front.hwnd) ?? Promise.resolve({ ok: false })).then((r) => r.ok, () => false));
    try {
      return await this.inOpenedChat(win, rule, name, signal, work);
    } finally {
      if (lifted) await this.o.driver.lower?.(win).catch(() => undefined);
    }
  }

  private async inOpenedChat<T>(win: DesktopWindow, rule: ChatOnly, name: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const from = await enterChat(this.o.driver, win, rule, name, { signal, ...(this.o.timing?.settleMs !== undefined ? { stepMs: this.o.timing.settleMs } : {}) });
    this.held.set(win.hwnd, { rule, name });
    try {
      return await work();
    } finally {
      this.held.delete(win.hwnd);
      const now = await this.o.driver.foregroundInfo().catch(() => null);
      if (now !== null && now.pid !== win.pid) await leaveChat(this.o.driver, win, rule, from);
    }
  }

  /** Throws when this program must not be driven. `windows` are the candidates about to be used. */
  async assertDrivable(id: string, exe: string, windows: DesktopWindow[]): Promise<void> {
    const base = baseName(exe);
    if (this.deniedProgram(id, base)) throw new DesktopRunError("REFUSED", "refused: " + exe + " is a terminal, a browser or the shell, or another program that holds code, passwords, mail or system settings; Harness-Studio never types into those");
    const chain = await this.chain();
    const pids = new Set(chain.map((c) => c.pid));
    const names = new Set(chain.map((c) => baseName(c.exe)));
    if (names.has(base) || windows.some((w) => pids.has(w.pid))) throw new DesktopRunError("REFUSED", "refused: " + exe + " is part of the process chain that runs Harness-Studio itself (" + chain.map((c) => c.exe).join(" > ") + ")");
  }

  private exeOf(id: string): string {
    // An update can rename the program: where the scan found it counts before what an older profile remembers.
    const app = this.app(id);
    const exe = (app?.path != null ? app.exe : null) ?? this.o.profiles.get(id)?.exe ?? app?.exe ?? app?.desktop.exe ?? null;
    if (exe === null || exe === "") throw new DesktopRunError("NOT_FOUND", "the program's file name is unknown; scan the system first");
    return exe.replace(/^.*[\\/]/, "");
  }

  /** The app's path when another installed app has the same file name (ChatGPT and ChatGPT Classic are both ChatGPT.exe): only it tells their windows apart. */
  private pathIfShared(id: string): string | undefined {
    const app = this.app(id);
    if (app?.path == null) return undefined;
    const exe = baseName(app.path);
    return this.o.apps().some((a) => a.id !== id && a.path != null && baseName(a.path) === exe && !isProgramOf(a.path, app.path!)) ? app.path : undefined;
  }

  /** The windows of this app's program, never those of another app with the same file name. */
  private async windowsOf(id: string, exe: string): Promise<DesktopWindow[]> {
    const path = this.pathIfShared(id);
    return ownWindows(await this.o.driver.listWindows({ exe, ...(path !== undefined ? { path } : {}) }), path);
  }

  /** The window to use, after every refusal. */
  async windowFor(id: string): Promise<{ win: DesktopWindow; exe: string }> {
    const exe = this.exeOf(id);
    // Refused before any look: listing windows over DevTools already attaches to the program's debugging port.
    await this.assertDrivable(id, exe, []);
    const windows = await this.guard(this.windowsOf(id, exe));
    await this.assertDrivable(id, exe, windows);
    const win = (this.o.pickWindow ?? chooseWindow)(windows);
    if (win === null) throw new DesktopRunError("NOT_RUNNING", "not running: no visible window of " + exe + " (start the app and sign in)");
    this.noteWay(id, win);
    return { win, exe };
  }

  /**
   * The app's real window. Many apps open a small start window first and replace it by the real one a few seconds later: the first is
   * not worked with (it is gone by then), the app is looked at again until a window with something in it is there.
   */
  private async pastStartScreen(id: string, found: { win: DesktopWindow; exe: string }, signal: AbortSignal): Promise<{ win: DesktopWindow; exe: string }> {
    const until = Date.now() + (this.o.startScreenMs ?? START_SCREEN_MS);
    let now = found;
    for (let looks = 0; !signal.aborted; looks++) {
      const snap = await this.o.driver.snapshot(now.win).catch(() => null);
      if (snap !== null && !isStartScreen(snap)) return now;
      if (Date.now() >= until) return now;
      await new Promise<void>((resolve) => setTimeout(resolve, looks < 5 ? 200 : 400));
      now = await this.windowFor(id).catch(() => now);
    }
    return now;
  }

  private async guard<T>(p: Promise<T>): Promise<T> {
    try {
      return await p;
    } catch (e) {
      if (e instanceof DesktopDriverError) throw new DesktopRunError(e.code, e.message);
      throw e;
    }
  }

  // ---------- reading and setting the app itself (desktop-control.ts) ----------

  private readonly titles = new Map<string, string>();
  private readonly modelLists = new Map<string, { at: number; models: AppModel[] }>();

  setModels(id: string, models: AppModel[] | null): void {
    if (models === null) this.modelLists.delete(id);
    else this.modelLists.set(id, { at: Date.now(), models });
    // Kept with the profile, so the router knows an app's models without opening it again.
    this.o.profiles.update(id, { models: models ?? [] });
    this.changed();
  }

  /** The models of the app's picker that can be chosen on this account, as last read. Empty: no picker, or never read. */
  modelsOf(id: string): AppModel[] {
    return (this.modelLists.get(id)?.models ?? this.o.profiles.get(id)?.models ?? []).filter((m) => m.usable);
  }

  /** The purpose title of the chat just started; it becomes the first line of the next message sent to that app. */
  setNextTitle(id: string, title: string | null): void {
    if (title === null) this.titles.delete(id);
    else this.titles.set(id, title);
  }

  /** One piece of work on a window under the same lock as every prompt. The caller has checked the window (operate.ts). */
  operate<T>(id: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.allowed(id)) throw new DesktopRunError("NOT_ALLOWED", id + " is not allowed to be driven; nothing was done");
    return this.guard(this.exclusive(id, signal, work));
  }

  /** Work on the app's window under the same lock and refusals as a routed prompt, for a connected app only. */
  async withWindow<T>(id: string, signal: AbortSignal | undefined, work: (win: DesktopWindow, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.allowed(id)) throw new DesktopRunError("NOT_ALLOWED", id + " is not allowed to be driven; nothing was done");
    if (this.o.profiles.get(id) === null) throw new DesktopRunError("NOT_CONNECTED", id + " is not connected yet (press Connect); nothing was done");
    const support = this.o.driver.supported();
    if (!support.ok) throw new DesktopRunError("UNSUPPORTED", support.reason);
    return this.exclusive(id, signal, async (s) => {
      const { win } = await this.windowFor(id);
      if (!this.keptBehind(win)) {
        const r = await this.guard(this.o.driver.foreground(win));
        if (!r.ok) throw new DesktopRunError("FOREGROUND", "could not bring the window to the front; nothing was done");
      }
      return this.inItsChat(id, win, s, () => work(win, s));
    });
  }

  updateProfile(id: string, patch: Partial<DesktopProfile>): void {
    this.o.profiles.update(id, patch);
  }

  // ---------- inspect (read-only) ----------

  /**
   * Looks at the app's window without touching it: the window list and ONE accessibility snapshot. Nothing is typed, clicked, focused or
   * invoked and the window is not brought forward. It still needs the user's consent for that app (the same switch Connect uses), and
   * every refusal of a routed prompt applies (host app, terminals, browsers, Harness-Studio's own process chain). Returns null when the
   * app is not allowed (so consent-less callers learn nothing about the user's windows).
   */
  async inspect(id: string, signal?: AbortSignal): Promise<DesktopInspection | null> {
    if (this.app(id) === undefined) throw new Error("Not a desktop app Harness-Studio knows: " + id);
    if (!this.allowed(id) || !this.o.driver.supported().ok) return null;
    const now = Date.now();
    let result: DesktopInspection;
    try {
      result = await this.exclusive(id, signal, async () => {
        let found: { win: DesktopWindow; exe: string };
        try {
          found = await this.windowFor(id);
        } catch (e) {
          if (e instanceof DesktopRunError && e.code === "NOT_RUNNING") return notRunningInspection(id, now, e.message);
          throw e;
        }
        // Chromium-based apps build their accessibility tree lazily: look again a few times before calling the window unreadable.
        let verdict = inspectSnapshot(id, found.win, await this.guard(this.o.driver.snapshot(found.win)), now);
        for (let i = 0; i < 3 && !verdict.inspectable; i++) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.o.timing?.settleMs ?? 700));
          verdict = inspectSnapshot(id, found.win, await this.guard(this.o.driver.snapshot(found.win)), now);
        }
        if (!verdict.inspectable && this.o.driver.wakeAccessibility !== undefined) {
          await checkAccessibilityWake(this.o.driver, found.win, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
          verdict = inspectSnapshot(id, found.win, await this.guard(this.o.driver.snapshot(found.win)), now);
        }
        return verdict;
      });
    } catch (e) {
      const code = e instanceof DesktopRunError ? e.code : "ERROR";
      result = { ...notRunningInspection(id, now, (e as Error).message), connectability: code === "REFUSED" ? "UNCONNECTABLE" : "NEEDS_ATTENTION" };
    }
    this.inspections.set(id, result);
    this.changed();
    return result;
  }

  lastInspection(id: string): DesktopInspection | null {
    return this.inspections.get(id) ?? null;
  }

  // ---------- Connect ----------

  /** The explicit Connect action: one harmless probe, a profile only if it round-trips. */
  async connect(id: string, opts: { signal?: AbortSignal; onStage?: (s: Stage) => void; onProgress?: (line: string) => void; trackStarted?: boolean; noLaunch?: boolean; quick?: boolean } = {}): Promise<CalibrationResult> {
    const first = await this.connectOnce(id, opts);
    const app = this.app(id);
    // Easiest way first: nothing worked through the window as it is (not running, or UI Automation sees nothing). One more try, with a
    // debuggable instance of the program started next to the user's own (never killing it). Only after the same refusals as any run.
    if (!first.ok && (first.status === "not-running" || first.status === "not-inspectable") && this.o.launcher !== undefined && app !== undefined && this.allowed(id) && !opts.signal?.aborted && opts.noLaunch !== true) {
      const exe = this.o.profiles.get(id)?.exe ?? app.exe ?? app.desktop.exe ?? null;
      try {
        if (exe !== null) await this.assertDrivable(id, exe, []);
        const l = await this.o.launcher(app);
        if (l.ok) {
          const found = await this.exclusive(id, opts.signal, (s) => this.waitForWindow(id, s)).catch(() => null);
          // A prompt's run closes what it started; the explicit Connect keeps it ready (nothing is tracked there).
          if (opts.trackStarted === true && l.status === "launched" && this.chatOnly(id) === undefined) {
            const pid = l.pid ?? found?.win.pid ?? 0;
            if (pid > 0) this.startedForUse.set(id, { pid });
          }
          const second = await this.connectOnce(id, opts);
          if (second.ok) return second;
          return { ...second, reason: second.reason + " (a debuggable instance was started: " + l.reason + ")" };
        }
        // Why it could not be started is what the user needs to read.
        return { ...first, reason: first.reason + " " + (l.status === "NOT_DEBUGGABLE" ? l.reason : "(starting it failed: " + l.reason + ")") };
      } catch { /* a refusal or a failed start leaves the first result standing */ }
    }
    return first;
  }

  /**
   * Connects the apps the user already has open, allowed and never calibrated, one at a time. Nothing is
   * launched and no window is brought forward (an app that is already running can simply be used); each app gets
   * a hard time limit and the whole pass a budget, so a window that will not answer cannot stall start-up.
   */
  async connectRunning(opts: { signal?: AbortSignal; budgetMs?: number; perAppMs?: number; onNote?: (line: string) => void } = {}): Promise<Array<{ id: string; name: string; ok: boolean; note: string }>> {
    const perAppMs = opts.perAppMs ?? 120_000;
    let budget = opts.budgetMs ?? 5 * 60_000;
    const out: Array<{ id: string; name: string; ok: boolean; note: string }> = [];
    for (const a of this.view()) {
      if (opts.signal?.aborted === true || budget <= 0) break;
      if (!a.allowed || a.profile !== null || a.installed === false) continue;
      // One used in its normal chat only is connected when a prompt needs it, never at start-up.
      if (this.chatOnly(a.id) !== undefined) continue;
      // A window of the app's program is what "open" means. The registry scan can be a little behind (an app
      // started a moment ago, or one started by a helper), so a "not running" from it is checked once more,
      // and an app with no window is left for a prompt to open.
      if (!a.running) {
        if (a.exe === null) continue;
        const open = await this.windowsOf(a.id, a.exe).catch(() => []);
        if (open.length === 0) continue;
      }
      const started = Date.now();
      const signals = [AbortSignal.timeout(Math.min(perAppMs, budget))];
      if (opts.signal !== undefined) signals.push(opts.signal);
      const r = await this.connect(a.id, { signal: AbortSignal.any(signals), noLaunch: true, quick: true }).catch(
        (e: unknown): CalibrationResult => ({ ok: false, status: "failed", reason: (e as Error).message, stages: [], at: Date.now() }),
      );
      budget -= Date.now() - started;
      const note = r.ok ? "connected (desktop)" : "not connected: " + r.reason;
      out.push({ id: a.id, name: a.name, ok: r.ok, note });
      opts.onNote?.(a.name + ": " + note);
    }
    return out;
  }

  private async connectOnce(id: string, opts: { signal?: AbortSignal; trackStarted?: boolean; onStage?: (s: Stage) => void; onProgress?: (line: string) => void; quick?: boolean } = {}): Promise<CalibrationResult> {
    const app = this.app(id);
    if (app === undefined) throw new Error("Not a desktop app Harness-Studio knows: " + id);
    const support = this.o.driver.supported();
    const fail = (status: CalibrationResult["status"], reason: string, code?: string): CalibrationResult => ({ ok: false, status, reason, stages: [], at: Date.now(), ...(code !== undefined ? { code } : {}) });
    let result: CalibrationResult;
    if (!support.ok) return fail("unsupported", support.reason);
    else if (!this.allowed(id)) return fail("failed", "switched off by you (Allow desktop control, or this app's own switch): nothing was done");
    else {
      this.calibrating.add(id);
      this.changed();
      try {
        result = await this.exclusive(id, opts.signal, async (signal) => {
          try {
            const first = await this.windowFor(id);
            const { win, exe } = this.o.onDemand?.() === true ? await this.pastStartScreen(id, first, signal) : first;
            if (opts.trackStarted === true && this.startedForUse.has(id)) this.noteStarted(id, win);
            return await this.inItsChat(id, win, signal, async () => {
            const assist = this.o.assist;
            if (this.o.onDemand?.() === true && assist !== undefined) {
              await unblockApp(this.o.driver, win, { folder: () => assist.folder(id), ...(assist.choose !== undefined ? { choose: assist.choose } : {}), ...(assist.loadMs !== undefined ? { loadMs: assist.loadMs } : {}), ...(assist.settleMs !== undefined ? { settleMs: assist.settleMs } : {}), native: (this.o.driver as { uia?: DesktopDriver }).uia ?? this.o.driver, signal, onStep: (detail) => opts.onStage?.({ stage: "app assistant", ok: true, detail, ms: 0 }) }).catch(() => false);
            }
            const folder = assist?.folder(id) ?? null;
            // With automatic connections the test message goes into a chat of its own, not into whatever the user has open.
            // A quick connect (the one a prompt uses) does not make or title a chat: it would be a chat the following
            // prompt never finds again (nothing was typed into it to recognise). The prompt starts the chat itself.
            let marker: string | null = null;
            if (this.o.onDemand?.() === true && opts.quick !== true) {
              const keep = this.o.profiles.get(id);
              // A just-started app draws its controls late: choosing a chat before they are there would leave the user's chat open.
              await readyWindow(this.o.driver, win, signal).catch(() => undefined);
              const chat = await ensureHarnessChat(this.o.driver, win, keep?.chat ?? null, { newChatShortcut: app.desktop.newChatShortcut ?? null, ...(keep?.newChatButton !== undefined ? { newChatHint: keep.newChatButton } : {}), settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: (await this.busyChat(win)) || (this.worksOnFiles(id) && keep?.chat !== undefined && keep.chat.folder !== folder) }).catch(() => null);
              if (chat?.state === "kept" || chat?.state === "reopened") marker = keep?.chat?.marker ?? null;
              else if (chat?.state === "current" && chat.occupied === true) {
                // The open conversation is the user's. A shortcut is the only safe way out of it, and
                // it only counts if it actually opens a fresh, empty chat.
                const fallbackShortcut = app.desktop.newChatShortcut ?? "ctrl+shift+o";
                await this.o.driver.press(win, fallbackShortcut).catch(() => undefined);
                await new Promise<void>((r) => setTimeout(r, 1200));
                const after = await this.o.driver.snapshot(win).catch(() => null);
                const emptied = after !== null && contentLines(after.nodes).length === 0 && findInput(after.nodes) !== null;
                if (!emptied) throw new DesktopRunError("OWNS_CHAT", "the app is showing the user's own conversation and offers no way to start a new one; nothing was sent");
                marker = newMarker();
              }
              // A new chat, or the app's empty start screen when it has no control for one: from now on it is Harness-Studio's.
              else if (chat !== null) marker = newMarker();
            }
            if ((opts.quick !== true && (await this.keepOwnProject(id, win, folder, signal, (detail) => opts.onStage?.({ stage: "own project", ok: true, detail, ms: 0 })))) && this.o.onDemand?.() === true) {
              // Choosing a project can reopen an old chat of it: a new one is started there, unless it shows an empty one.
              if (!emptyChat((await this.o.driver.snapshot(win)).nodes)) await ensureHarnessChat(this.o.driver, win, null, { newChatShortcut: app.desktop.newChatShortcut ?? null, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: true }).catch(() => null);
              marker ??= newMarker();
            }
            const tryIt = (over: { keepBehind: boolean; onSent?: () => Promise<void> }) => calibrate(this.o.driver, { id, exe, ...(this.pathIfShared(id) !== undefined ? { path: this.pathIfShared(id)! } : {}), newChatShortcut: app.desktop.newChatShortcut ?? null }, { signal, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}), pickWindow: () => win, ...over, ...(marker !== null ? { marker } : {}), ...(opts.quick === true ? { quick: true } : {}), ...(opts.onStage !== undefined ? { onStage: opts.onStage } : {}), ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}) });
            let done = await tryIt({ keepBehind: this.keptBehind(win) });
            // Its controls take no message from behind (Microsoft Copilot): as for a prompt, it gets the focus for the send only, unseen.
            if (!done.ok && (done.code === "NEEDS_FRONT" || done.code === "NO_SEND") && this.keptBehind(win) && this.o.driver.holdUnseen !== undefined && !signal.aborted) {
              const before = await this.o.driver.foregroundInfo().catch(() => null);
              if (before?.hwnd !== win.hwnd && (await this.o.driver.holdUnseen(win).catch(() => ({ ok: false }))).ok) {
                let back = false;
                const handBack = async (): Promise<void> => {
                  if (back) return;
                  back = true;
                  await this.o.driver.letBack?.(win, before?.hwnd).catch(() => undefined);
                };
                const first = done.stages;
                done = await tryIt({ keepBehind: false, onSent: handBack }).finally(handBack);
                done.stages = [...first, ...done.stages];
              }
            }
            // Which folder the chat was made in, so a chat of another folder is not continued later.
            if (this.worksOnFiles(id) && folder !== null && done.profile?.chat !== undefined) done.profile.chat = { ...done.profile.chat, folder };
            return done;
            });
          } catch (e) {
            const code = e instanceof DesktopRunError ? e.code : "ERROR";
            return fail(code === "NOT_RUNNING" ? "not-running" : code === "STOPPED" ? "stopped" : "failed", (e as Error).message, code);
          }
        });
      } catch (e) {
        result = fail("failed", (e as Error).message);
      } finally {
        this.calibrating.delete(id);
      }
    }
    if (result.ok && result.profile !== undefined) {
      const keep = this.o.profiles.get(id);
      this.o.profiles.set({ ...result.profile, ...(this.ways.get(id) !== undefined ? { way: this.ways.get(id)!.way } : {}), ...(keep?.modelPicker !== undefined ? { modelPicker: keep.modelPicker } : {}), ...(keep?.effortControl !== undefined ? { effortControl: keep.effortControl } : {}), ...(keep?.models !== undefined ? { models: keep.models } : {}),...(keep?.newChatButton !== undefined ? { newChatButton: keep.newChatButton } : {}), ...(keep?.chats !== undefined ? { chats: keep.chats } : {}), ...(keep?.chat !== undefined && result.profile.chat === undefined ? { chat: keep.chat } : {}) });
    }
    this.lastConnect.set(id, { ok: result.ok, status: result.status, reason: result.reason, at: result.at, stages: result.stages, ...(result.code !== undefined ? { code: result.code } : {}) });
    this.changed();
    // With automatic connections the app's model list is read too (the picker is opened and closed; nothing is chosen). Never fatal.
    // A quick connect (before a real prompt) does not wait for it: the prompt's step matters more than the picker.
    if (result.ok && this.o.onDemand?.() === true && opts.signal?.aborted !== true) {
      const listing = makeControl(this, id).listModels(opts.signal !== undefined ? { signal: opts.signal } : {}).catch(() => undefined);
      if (opts.quick === true) void listing; else await listing;
    }
    return result;
  }

  /** Records a connection that ended in a fault instead of a result, so the app's row says why. */
  noteFailed(id: string, reason: string): CalibrationResult {
    const at = Date.now();
    this.lastConnect.set(id, { ok: false, status: "failed", reason, at, stages: [], code: "ERROR" });
    this.changed();
    return { ok: false, status: "failed", reason, at, stages: [], code: "ERROR" };
  }

  // ---------- a routed prompt ----------

  /** How the last human-like run of each app went (mode, failure cause), for the record and the report. */
  readonly lastHumanLike = new Map<string, { at: number; ok: boolean; mode: HumanLikeMode | null; failure?: HumanLikeFailure; detail: string; foregroundRestored: boolean | null; clipboardRestored: boolean; readVia: HumanLikeResult["readVia"] }>();

  /**
   * The last resort: launch (when a launcher is configured and the app is not running) or find the window, then operate it like a person.
   * Same switch, same refusals (terminals, browsers, the app that hosts Harness-Studio) and same lock as every other run. Never closes a window.
   */
  async humanLike(id: string, prompt: string, signal?: AbortSignal): Promise<HumanLikeResult> {
    const refuse = (failure: HumanLikeFailure, detail: string): HumanLikeResult => ({ ok: false, reply: "", mode: null, failure, detail, stages: [], clipboardRestored: true, foregroundRestored: null, verifiedNew: false, readVia: null, ms: 0 });
    if (!this.allowed(id)) return refuse("refused", id + " is switched off (Routing > Autopilot: Allow desktop control, or this app's own switch); nothing was sent");
    const support = this.o.driver.supported();
    if (!support.ok) return refuse("error", support.reason);
    let result: HumanLikeResult;
    try {
      result = await this.exclusive(id, signal, async (s) => {
        const found = await this.openWindow(id, s);
        return this.inItsChat(id, found.win, s, async () => {
        await this.keepOwnProject(id, found.win, this.o.assist?.folder(id) ?? null, s, () => undefined);
        return humanLikeAsk(this.o.driver, found.win, prompt, { signal: s, unseen: this.keptBehind(found.win), assertDrivable: (w) => this.assertDrivable(id, found.exe, [w]), ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
        });
      });
    } catch (e) {
      const code = e instanceof DesktopRunError ? e.code : "ERROR";
      result = refuse(code === "NOT_RUNNING" || code === "NOT_FOUND" ? "no-input-found" : code === "REFUSED" ? "refused" : code === "STOPPED" ? "stopped" : "error", (e as Error).message);
    }
    this.lastHumanLike.set(id, { at: Date.now(), ok: result.ok, mode: result.mode, ...(result.failure !== undefined ? { failure: result.failure } : {}), detail: result.detail, foregroundRestored: result.foregroundRestored, clipboardRestored: result.clipboardRestored, readVia: result.readVia });
    // The app was opened for this prompt only: it is closed again, so the screen is as it was.
    const closed = result.ok ? this.closeWhenIdle(id) : this.closeIfStarted(id);
    if (closed !== null) result = { ...result, detail: result.detail.replace(/\.?$/, ".") + " Closed " + closed + " again (it was opened for this prompt)." };
    this.changed();
    return result;
  }

  private async *streamHumanLike(id: string, req: HarnessModelRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const title = this.titles.get(id);
    const prompt = (title !== undefined ? "Task: " + title.replace(/\s+/g, " ").slice(0, 120) + "\n" : "") + desktopPrompt(req);
    const r = await this.humanLike(id, prompt, signal);
    if (signal.aborted) return;
    if (!r.ok) {
      yield { type: "error", error: { kind: r.failure === "no-reply" || r.failure === "send-not-confirmed" ? "network" : "invalid_request", detail: "[" + (r.failure ?? "error") + "] " + r.detail } };
      return;
    }
    this.titles.delete(id);
    yield { type: "answered-by", appId: id, modelId: null, transport: "DESKTOP", modelSource: "requested" };
    yield { type: "thinking-delta", text: "Operated " + id + " like a person (last resort), mode: " + r.mode + " (" + r.detail + ")\n" };
    const { text, calls } = desktopReply(r.reply, prompt, req);
    if (text === "" && calls.length === 0) {
      yield { type: "error", error: { kind: "network", detail: "[no-reply] no usable answer in " + id + "'s window" } };
      return;
    }
    if (text !== "") yield { type: "text-delta", text };
    for (const call of calls) yield { type: "tool-call", id: "desk_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
    yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
  }

  /** One step of the app as a model: provider events Harness-Studio's loop understands. */
  async *stream(id: string, req: HarnessModelRequest, signal: AbortSignal, opts: DesktopRunOptions = {}): AsyncGenerator<ProviderEvent> {
    if (opts.humanLike === true) {
      yield* this.streamHumanLike(id, req, signal);
      return;
    }
    // Fail closed: an app that was not allowed or not connected is never driven.
    if (!this.allowed(id)) {
      yield { type: "error", error: { kind: "invalid_request", detail: id + " is switched off (Routing > Autopilot: Allow desktop control, or this app's own switch); nothing was sent" } };
      return;
    }
    // An app the router offered because it could be opened (no profile yet) is opened and connected now: a prompt never
    // ends in "press Connect" when the user has allowed the app and on-demand use is on.
    if (this.o.profiles.get(id) === null && this.o.onDemand?.() === true && this.app(id)?.installed !== false && (opts.named === true || !this.resting(id))) {
      // Said as it happens: opening and testing an app takes minutes on a slow start, and the router stops a step that stays silent.
      const opening = this.app(id)?.name ?? id;
      yield { type: "thinking-delta", text: "Opening " + opening + " and connecting it\u2026\n" };
      const said: string[] = [];
      const started = Date.now();
      // A prompt gives one attempt a short budget: a window that will not appear cannot hold the prompt for minutes.
      const budget = AbortSignal.timeout(CONNECT_FOR_PROMPT_MS);
      const connecting = this.connect(id, { signal: AbortSignal.any([signal, budget]), onStage: (s) => said.push(s.stage + (s.ok ? "" : " did not work")), onProgress: (line) => said.push(line), trackStarted: true, quick: true });
      yield* relay(connecting, said, opening, () => "still connecting (" + Math.round((Date.now() - started) / 1000) + " s)");
      const connected = await connecting;
      if (signal.aborted) {
        this.closeIfStarted(id);
        return;
      }
      if (!connected.ok) {
        // Out of time is a failure like any other: the next prompt does not spend as long on it again.
        if (budget.aborted) this.lastConnect.set(id, { ok: false, status: "failed", reason: "it was not ready after " + Math.round(CONNECT_FOR_PROMPT_MS / 1000) + " s", at: Date.now(), stages: connected.stages, code: "TIMEOUT" });
        this.closeIfStarted(id);
        yield { type: "error", error: { kind: "invalid_request", detail: id + " could not be connected: " + connected.reason } };
        return;
      }
    }
    const profile = this.o.profiles.get(id);
    if (profile === null) {
      yield { type: "error", error: { kind: "invalid_request", detail: id + " is not connected yet (press Connect in Routing > Apps); nothing was sent" } };
      return;
    }
    // The app failed a moment ago (closed, signed out, or a window nothing can read): it is not opened again yet.
    if (opts.named !== true && this.resting(id)) {
      const lastAt = this.lastConnect.get(id)?.reason ?? "its last run failed";
      yield { type: "error", error: { kind: "invalid_request", detail: id + " is left alone for a few minutes after its last failure: " + lastAt } };
      return;
    }
    const support = this.o.driver.supported();
    if (!support.ok) {
      yield { type: "error", error: { kind: "invalid_request", detail: support.reason } };
      return;
    }
    const title = this.titles.get(id);
    // Never assumed: only an app known to change files, and only with the user's permission.
    const acting: DesktopActing | null = opts.mayAct === true && this.app(id)?.desktop.capabilities?.files === true ? { cwd: opts.cwd ?? null } : null;
    const asked = (title !== undefined ? "Task: " + title.replace(/\s+/g, " ").slice(0, 120) + "\n" : "") + desktopPrompt(req, acting);
    // The prompt as it is really sent: a new chat of Harness-Studio's gets its marker as the first line.
    let prompt = asked;
    // The app still has this conversation in its chat: the messages it was given are the start of these.
    const before = this.inChat.get(id);
    this.inChat.delete(id);
    const goesOn = opts.conversation !== undefined && opts.newChat !== true && opts.whole !== true && before?.conversation === opts.conversation
      && before.messages.length < req.messages.length && before.messages.every((m, i) => req.messages[i]?.id === m);
    const project = (opts.project ?? "").replace(/[\\/]+$/, "").toLowerCase();
    let reply: string;
    const name = this.app(id)?.name ?? id;
    // What the app is doing, said as it happens: the work below runs while these lines are passed on.
    const progress: string[] = [];
    let answeredModel: string | null = null;
    try {
      const work = this.exclusive(id, signal, async (s) => {
        // A connected app the user has closed is started again.
        const { win } = this.o.onDemand?.() === true ? await this.openWindow(id, s) : await this.windowFor(id);
        return this.inItsChat(id, win, s, async () => {
        const ownChat = this.o.onDemand?.() === true;
        const shortcut = profile.newChatShortcut ?? this.app(id)?.desktop.newChatShortcut ?? null;
        const known = profile.chats?.[project] ?? (profile.chats === undefined ? profile.chat : undefined) ?? null;
        let marker = known?.marker ?? null;
        // The folder the app is to be in: the task's own when it may change files there, else the harness's folder for it.
        const folder = acting?.cwd ?? this.o.assist?.folder(id) ?? null;
        const otherFolder = this.worksOnFiles(id) && folder !== null && known !== null && known.folder !== folder;
        /** Remembered as soon as it is there, so a prompt that fails does not leave a chat nobody finds again. */
        const remember = async (): Promise<void> => {
          if (!ownChat || marker === null) return;
          const nodes = (await this.o.driver.snapshot(win).catch(() => null))?.nodes ?? [];
          const same = known?.marker === marker ? known : null;
          this.o.profiles.update(id, this.keepChat(id, project, { ...chatMemory(marker), ...entryOf(nodes, same), ...(this.worksOnFiles(id) && folder !== null ? { folder } : {}) }));
        };
        if (ownChat) {
          await readyWindow(this.o.driver, win, s);
          let chat = await ensureHarnessChat(this.o.driver, win, known, { newChatShortcut: shortcut, ...(profile.newChatButton !== undefined ? { newChatHint: profile.newChatButton } : {}), settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: opts.newChat === true || otherFolder });
          if ((chat.state === "kept" || chat.state === "reopened") && !(await this.waitFree(win, s, (line) => progress.push(line)))) {
            // It cannot be used: only then another one is made.
            chat = await ensureHarnessChat(this.o.driver, win, null, { newChatShortcut: shortcut, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: true });
          }
          // The app is on a screen with no message box (a landing page, a banner, a sign-in wall).
          // This is the case that used to end in "no message box found". Run the same recovery that a
          // first connection uses — dismiss, retry, open a project, answer a folder dialog — then look again.
          if (chat.state === "lost" || (chat.state === "current" && chat.occupied === true)) {
            const assistant = this.o.assist;
            if (assistant !== undefined) {
              const settled = await unblockApp(this.o.driver, win, {
                folder: () => folder ?? this.o.assist?.folder(id) ?? "",
                settleMs: this.o.timing?.settleMs ?? 1200,
                signal: s,
                ...(assistant.choose !== undefined ? { choose: assistant.choose } : {}),
                native: (this.o.driver as { uia?: DesktopDriver }).uia ?? this.o.driver,
              }).catch(() => false);
              if (settled) progress.push("cleared a screen that was hiding the message box");
              chat = await ensureHarnessChat(this.o.driver, win, known, { newChatShortcut: shortcut, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: opts.newChat === true || otherFolder }).catch(() => chat);
            }
          }
          if (chat.state === "lost") {
            // Recovery ran and no message box appeared: there is nowhere to type, so nothing is sent.
            throw new DesktopRunError("NO_INPUT", "the app is on a screen with no message box and could not be moved past it; nothing was sent");
          }          if (chat.state === "new") {
            marker = newMarker();
            progress.push("started a new chat for Harness-Studio");
          } else if (chat.state === "current") {
            if (chat.occupied === true) {
              const fallbackShortcut = shortcut ?? "ctrl+shift+o";
              await this.o.driver.press(win, fallbackShortcut).catch(() => undefined);
              await new Promise<void>((r) => setTimeout(r, 1200));
              // A shortcut that did nothing leaves the user's own conversation on screen. Typing into
              // it would hijack their chat, so the run stops and says why.
              const after = await this.o.driver.snapshot(win).catch(() => null);
              const emptied = after !== null && contentLines(after.nodes).length === 0 && findInput(after.nodes) !== null;
              if (!emptied && chat.occupied === true) {
                throw new DesktopRunError("OWNS_CHAT", "the app is showing the user's own conversation and offers no way to start a new one; nothing was sent");
              }
              marker = newMarker();
              progress.push("started a fresh chat session for Harness-Studio");
            } else {
              // The app's start screen (a greeting and nothing else) becomes Harness-Studio's chat: the message
              // that follows starts with its marker, so it is recognised again later.
              marker = newMarker();
              progress.push("no new-chat control found: using the app's empty chat, kept for Harness-Studio");
            }
          } else progress.push("continuing the Harness-Studio chat");
          // Every message starts with the chat's marker, so the chat is recognised however long it gets.
          const kept = chat.state === "kept" || chat.state === "reopened";
          const said = goesOn && (chat.state === "kept" || chat.state === "reopened") ? followUpPrompt(req.messages.slice(before!.messages.length), acting === null && offersWrite(req)) : kept && !goesOn ? NEW_TASK + "\n" + asked : asked;
          if (marker !== null) prompt = marker + "\n" + said;
        }
        if ((await this.keepOwnProject(id, win, folder, s, (line) => progress.push(line))) && ownChat) {
          // Choosing a project can reopen an old chat of it: a new one is started there.
          // An empty one there is used as it is: another would only leave it behind.
          if (!emptyChat((await this.o.driver.snapshot(win)).nodes)) await ensureHarnessChat(this.o.driver, win, null, { newChatShortcut: shortcut, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: true }).catch(() => null);
          // A new chat can fall back to the project used last: looked at once more, and nothing is sent in one of the user's.
          await this.keepOwnProject(id, win, folder, s, (line) => progress.push(line));
          marker = newMarker();
          prompt = marker + "\n" + asked;
        }
        await remember();
        if (opts.model !== undefined || opts.effort !== undefined) {
          // A choice that cannot be verified leaves the app's own model in place, and says so.
          const chosen = await makeControl(this, id).selectIn(win, s, { ...(opts.model !== undefined ? { model: opts.model } : {}), ...(opts.effort !== undefined ? { effort: opts.effort } : {}) })
            .catch((e: unknown) => { if (s.aborted) throw e; return { ok: false, selected: null, effort: null, note: (e as Error).message }; });
          if (chosen.ok) answeredModel = chosen.selected;
          progress.push(chosen.ok ? "model " + (chosen.selected ?? "(the app's own)") + (chosen.effort !== null ? ", effort " + chosen.effort : "") : "could not choose " + [opts.model, opts.effort].filter(Boolean).join(" / ") + " (" + (chosen.note ?? "not verified") + "); using the app's own");
        }
        // An app with a mode switch by its message box: the local model picks the mode for this request.
        const pick = this.o.assist?.pick;
        if (pick !== undefined && this.chatOnly(id) === undefined) {
          const mode = await chooseMode(this.o.driver, win, asked, pick).catch(() => null);
          if (mode !== null) progress.push("mode " + mode);
        }
        // How the answer can be read back: the accessibility tree when the app puts its chat in it, else its
        // own Copy control, a capture of its window read by OCR, and a small local vision model as the last eyes.
        const shape = await this.o.driver.snapshot(win).catch(() => null);
        const treeText = shape === null ? 1 : contentLines(shape.nodes).length;
        // A window that keeps its page from UI Automation is read from its pixels, which Windows captures behind other windows too
        // (PrintWindow): it never has to come forward for that.
        if (treeText === 0 && !isCdpWindow(win) && this.keptBehind(win)) progress.push("its window shows no text to Windows, so its answer is read from a picture of the window");
        const readers = {
          ...(this.o.driver.copyText !== undefined || this.o.driver.ocrWindow !== undefined
            ? { altReader: makeAltReader(this.o.driver, win, { allowKeys: !this.keptBehind(win) }) }
            : {}),
          ...(this.o.driver.wakeAccessibility !== undefined ? { wake: () => this.o.driver.wakeAccessibility!(win) } : {}),
        };
        const converseNow = (text: string) => converse(this.o.driver, win, text, { signal: s, profile, chatChosen: ownChat, keepBehind: this.keptBehind(win), keysUnseen: this.startedForUse.has(id), ...readers, onProgress: (line) => progress.push(line), onStage: (st) => progress.push(st.stage + (st.ok ? "" : " did not work: " + st.detail.slice(0, 140))), newChatShortcut: !ownChat && opts.newChat === true ? shortcut : null, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
        const bad = (): Record<string, number> => Object.fromEntries(Object.entries(this.o.profiles.get(id)?.badModels ?? {}).filter(([, at]) => Date.now() - at < BAD_MODEL_MS));
        /** What the app's model control shows, without opening it. */
        const shownModel = async (): Promise<string | null> => {
          const nodes = (await this.o.driver.snapshot(win).catch(() => null))?.nodes ?? [];
          const p = findPicker(nodes, undefined, win, "model");
          return p === null ? null : norm(p.name);
        };
        const ask = async (text: string): Promise<Learned> => {
          const model = await shownModel();
          const from = Date.now();
          let answered = false;
          let refusedIt = false;
          let length: number | null = null;
          const warm = this.answeredSinceOpen.has(id) || !this.startedForUse.has(id);
          try {
            const r = await converseNow(text);
            answered = true;
            length = r.reply.length;
            this.answeredSinceOpen.add(id);
            return r;
          } catch (e) {
            refusedIt = e instanceof DesktopRunError && e.code === "NO_MODEL";
            throw e;
          } finally {
            // One that kept the prompt waiting (or never answered, or cannot be used) is not used by the harness again today. It is kept
            // under the name the app's control shows, which is what the next prompt looks at (its list may call it something longer).
            const slow = modelWasSlow({ ms: Date.now() - from, asked: text.length, answered: length, warm }) && !s.aborted;
            if (model !== null && (refusedIt || slow)) this.o.profiles.update(id, { badModels: { ...bad(), [model]: refusedIt ? Date.now() : Date.now() - BAD_MODEL_MS + SLOW_MODEL_REST_MS } });
            else if (answered && model !== null && bad()[model] !== undefined) this.o.profiles.update(id, { badModels: Object.fromEntries(Object.entries(bad()).filter(([m]) => m !== model)) });
          }
        };
        const now = opts.model === undefined ? await shownModel() : null;
        if (now !== null && bad()[now] !== undefined) {
          const control = makeControl(this, id);
          // The one that took over last time is chosen without reading the whole list again: that costs seconds in every new chat.
          const last = this.o.profiles.get(id)?.insteadOf;
          const quick = last !== undefined && last.from === now && !Object.keys(bad()).some((m) => m === last.model.id || m.includes(norm(last.model.label))) ? last.model : null;
          const quickOk = quick !== null && (await control.selectIn(win, s, { model: quick.id, known: [{ ...quick, usable: true, descr: "" }] }).catch(() => null))?.ok === true;
          const models = quickOk ? [{ ...quick!, usable: true, descr: "" }] : await control.modelsIn(win, s).catch(() => []);
          const next = quickOk ? quick!.id : replacementModel(models, new Set([...Object.keys(bad()), ...models.filter((m) => now.includes(norm(m.label))).map((m) => m.id)]));
          const label = models.find((m) => m.id === next)?.label ?? next;
          if (next !== null && (quickOk || (await control.selectIn(win, s, { model: next, known: models }).catch((e: unknown) => { progress.push("could not switch its model: " + (e as Error).message); return { ok: false }; })).ok)) {
            answeredModel = label;
            this.o.profiles.update(id, { insteadOf: { from: now, model: { id: next, label: label ?? next } } });
            progress.push("its model was too slow or unusable last time: switched to " + label);
          } else {
            // Never a model nobody chose (it could be a paid one).
            const after = await shownModel();
            if (after !== now) throw new DesktopRunError("NO_MODEL", "the app now shows " + (after ?? "no model") + " instead of " + (label ?? now) + "; nothing was sent (choose the model in the app)");
          }
        }
        const learned = await ask(prompt).catch(async (e: unknown) => {
          // The model chosen in the app cannot be used: others that cost nothing are chosen there, one after the other, and asked again.
          const cannot = (x: unknown): x is DesktopRunError => x instanceof DesktopRunError && x.code === "NO_MODEL";
          if (!cannot(e)) throw e;
          const shown = await shownModel();
          const control = makeControl(this, id);
          const models = await control.modelsIn(win, s).catch(() => []);
          const label = (m: string | null) => models.find((x) => x.id === m)?.label ?? m ?? "its chosen model";
          const refused = bad();
          let now = models.find((m) => m.selected === true)?.id ?? null;
          let last = e;
          for (let tries = 0; tries < MODEL_TRIES; tries++) {
            if (now !== null) refused[now] = Date.now();
            this.o.profiles.update(id, { badModels: refused });
            const next = replacementModel(models, new Set(Object.keys(refused)));
            if (next === null) throw new DesktopRunError("NO_MODEL", last.message + "; " + (models.length === 0 ? "its model list could not be read" : "no other free model could be found among its " + models.length) + ", so choose one in the app");
            const chosen = await control.selectIn(win, s, { model: next, known: models });
            if (!chosen.ok) throw new DesktopRunError("NO_MODEL", last.message + "; choosing " + label(next) + " did not work (" + (chosen.note ?? "not verified") + ")");
            answeredModel = label(next);
            progress.push("the app could not use " + label(now) + ": switched to " + label(next));
            now = next;
            try {
              const r = await ask(prompt);
              if (shown !== null) this.o.profiles.update(id, { insteadOf: { from: shown, model: { id: next, label: label(next) } } });
              return r;
            } catch (x) {
              if (!cannot(x)) throw x;
              last = x;
            }
          }
          throw last;
        }).catch(async (e: unknown) => {
          // An app kept behind other windows cannot always send through its controls (Gemini's window takes
          // the text but ignores a background invoke). The same message is tried once with the window in
          // front, but invisible, so that nothing of the user's is covered; it goes back as soon as the message is out.
          const code = e instanceof DesktopRunError ? e.code : e instanceof DesktopDriverError ? e.code : "";
          if (!this.keptBehind(win) || (code !== "NO_SEND" && code !== "NEEDS_FRONT")) throw e;
          progress.push("its controls could not send it from behind; giving it the focus out of sight, for the send only");
          const fallback = await humanLikeAsk(this.o.driver, win, prompt, { signal: s, profile, preferBackground: false, unseen: true, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
          if (!fallback.ok) throw new DesktopRunError("NO_SEND", "kept in the background it could not send, and in front it still could not (" + fallback.failure + "): " + fallback.detail);
          if (fallback.mode === "brief-foreground") progress.push("sent with its window in front" + (fallback.foregroundRestored === true ? ", your previous window put back" : ""));
          const learned: Learned = { input: profile.input, insert: profile.insert, send: profile.send, quietMs: profile.quietMs ?? 1500, reply: fallback.reply, echoFound: false, timedOut: false, clipboardRestored: fallback.clipboardRestored, readVia: fallback.readVia ?? "uia" };
          return learned;
        });
        // What worked this time is kept (a send way that changed, a new quiet period, the chat to come back to).
        this.o.profiles.update(id, { insert: learned.insert, send: learned.send, quietMs: learned.quietMs, verifiedAt: Date.now(), ...(win.version !== "" ? { appVersion: win.version } : {}), });
        // Its entry can have another id and a title by now.
        await remember();
        return answeredModel !== null ? withoutSwitchNotice(learned.reply) : learned.reply;
        });
      }, (line) => progress.push(line));
      const started = Date.now();
      yield* relay(work, progress, name, () => "working (" + Math.round((Date.now() - started) / 1000) + " s)");
      reply = await work;
    } catch (e) {
      // The app was opened for this prompt: it is closed again even when the step failed or was stopped,
      // so a slow or broken app is not left open and the next one can take over.
      this.closeIfStarted(id);
      if (signal.aborted) return;
      const err = e instanceof DesktopRunError ? e : new DesktopRunError("ERROR", (e as Error).message);
      // A stop is the user's, not the app's: it is not counted as a failure, so the next prompt may use it at once.
      if (err.code === "STOPPED") return;
      // The chat itself is full: the next prompt gets another one.
      if (CHAT_FULL.test(err.message)) {
        const { [project]: _full, ...chats } = this.o.profiles.get(id)?.chats ?? {};
        this.o.profiles.update(id, { chat: undefined, chats });
      }
      this.lastConnect.set(id, { ok: false, status: err.code === "NOT_INSPECTABLE" ? "not-inspectable" : err.code === "NOT_RUNNING" ? "not-running" : "failed", reason: err.message, at: Date.now(), stages: [], code: err.code });
      yield { type: "error", error: { kind: err.code === "TIMEOUT" || err.code === "NO_REPLY" ? "network" : err.code === "LIMIT" ? limitKind(err.message) : "invalid_request", detail: err.message } };
      return;
    }
    // It answered: what failed before is over.
    if (this.lastConnect.get(id)?.ok === false) this.lastConnect.delete(id);
    this.titles.delete(id);
    if (opts.conversation !== undefined) this.inChat.set(id, { conversation: opts.conversation, messages: req.messages.map((m) => m.id) });
    // "open app, type prompt, use answer, close": the one this prompt started goes away again; one the user had open stays.
    const closed = this.closeWhenIdle(id);
    if (closed !== null) yield { type: "thinking-delta", text: "Closed " + closed + " again (it was opened for this prompt).\n" };
    yield { type: "answered-by", appId: id, modelId: answeredModel, transport: "DESKTOP", modelSource: "requested" };
    const { text, calls } = desktopReply(reply, prompt, req, acting !== null);
    // Half an answer is never taken for the whole one: what it left out would look as if the app had not done it.
    if (calls.length === 0 && lostItsStart(text)) {
      this.inChat.delete(id);
      yield { type: "error", error: { kind: "network", detail: "only the end of the answer could be read in " + id + "'s window" } };
      return;
    }
    if (text === "" && calls.length === 0) {
      yield { type: "error", error: { kind: "network", detail: "no usable answer in " + id + "'s window" } };
      return;
    }
    if (text !== "") yield { type: "text-delta", text };
    for (const call of calls) yield { type: "tool-call", id: "desk_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
    yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
  }
}
