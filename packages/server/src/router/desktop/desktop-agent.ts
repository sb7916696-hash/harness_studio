/**
 * Desktop apps as models: the DESKTOP transport. A chatbot or desktop agent app is driven through the accessibility API
 * (driver.ts) as a plain thinker: THE-VEL sends the same text-command prompt a CLI agent gets, reads the reply, and takes only
 * `<tool_call>` blocks from it. The app never touches a file; THE-VEL's permission engine runs every command.
 *
 * Safety, all enforced here and in the driver (docs/engineering/DESKTOP_AGENTS.md):
 *  - desktop control is ALLOWED BY DEFAULT (owner decision: nobody is asked); the user can switch it off (Routing > Autopilot) or switch one app off, and then nothing is driven; it is only driven by Connect, a routed prompt that picked it, or the autopilot's connect step;
 *  - never at start-up, never from the CLI connection ladder (this module has no timers and starts nothing by itself);
 *  - the app that hosts THE-VEL (its own process ancestors), Claude Desktop, terminals and browsers are refused;
 *  - one run at a time over the whole screen (there is one foreground window), a stop control, hard timeouts;
 *  - what the app writes is untrusted data.
 */
import { chooseMode, type Pick } from "./mode-choice.js";
import { isCdpWindow } from "./cdp-driver.js";
import { appsHidden } from "./hidden-launch.js";
import { keepingBehind } from "./stay-behind.js";
import { ensureOwnProject } from "./own-project.js";
import { unblockApp } from "./app-assistant.js";
import { chatMemory, ensureHarnessChat, newMarker } from "./harness-chat.js";
import { makeControl } from "./desktop-control.js";
import { FILE_INSTRUCTIONS, parseFileBlocks, workspacePath } from "./file-reply.js";
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { parseReply, textModePrompt } from "../cli-text.js";
import type { AppModel } from "../control.js";
import { calibrate, converse, DesktopRunError, readyWindow, type CalibrationResult, type Stage, type Timing } from "./calibrate.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow } from "./driver.js";
import { chooseWindow, withoutEchoedCalls, looksBusy } from "./heuristics.js";
import { humanLikeAsk, type HumanLikeFailure, type HumanLikeMode, type HumanLikeResult } from "./human-like.js";
import { inspectSnapshot, notRunningInspection, type DesktopInspection } from "./inspect.js";
import { checkAccessibilityWake } from "./a11y-wake.js";
import type { DesktopProfile, ProfileStore } from "./profiles.js";

/** The data an app's registry entry may carry for this transport (app-registry.json `desktop`). Every field is optional. */
export interface RegistryDesktop {
  /** The program's file name when the scan's path is not it (a packaged app). */
  exe?: string;
  /** A shortcut that starts a new chat, only if it was checked on a real install. */
  newChatShortcut?: string;
  /** The program's UI framework when a person or a real-install check knows it (cookbook names: electron, webview2, qt, wpf, java, flutter ...). It wins over what the install folder's file names suggest (router/desktop/knowledge.ts). */
  framework?: string;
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
  /** What granting it lets THE-VEL do. */
  grantText: string;
  platform: { supported: boolean; reason: string };
  profile: null | { insert: string; send: string; input: string; quietMs: number; calibratedAt: number; verifiedAt: number; appVersion: string | null; newChatShortcut: string | null; hasModelPicker: boolean };
  lastConnect: null | { ok: boolean; status: string; reason: string; at: number; stages: Stage[] };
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

export const GRANT_TEXT = "Brings the app's window to the front and types into it.";

/** Never driven: they host or contain THE-VEL, or they are where the user types commands and browses. */
const HOST_APP_IDS = new Set(["claude"]);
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
/** Claude in any spelling (claude, claude-code, Claude Desktop, AnthropicClaude): it can host THE-VEL. */
const DENIED_PATTERN = /^(anthropic)?claude([-_ .]|$)/;
const baseName = (exe: string) => exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
/** How often a running desktop job looks whether the user has switched desktop control (or the app) off meanwhile. */
const OFF_SWITCH_POLL_MS = 100;

/**
 * The driver with one more refusal: a window that shows a password field (a sign-in, a password manager, a key form) is left alone, so
 * the snapshot never reaches anything that would type. Programs a test explicitly allows (`unsafeAllowExes`) are exempt.
 */
function refusePasswordWindows(driver: DesktopDriver, exempt: ReadonlySet<string>): DesktopDriver {
  return new Proxy(driver, {
    get(target, prop) {
      if (prop === "snapshot") {
        return async (...args: Parameters<DesktopDriver["snapshot"]>) => {
          const snap = await target.snapshot(...args);
          if (snap.passwordField === true && !exempt.has(baseName(args[0].exePath))) throw new DesktopRunError("REFUSED", "refused: the window of " + args[0].exePath.replace(/^.*[\\/]/, "") + " shows a password field; THE-VEL does not type into such a window");
          return snap;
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
  /** The processes above THE-VEL's server, itself first. Default: asked from the driver, once. */
  hostChain?: () => Promise<Array<{ pid: number; exe: string }>>;
  /** Programs a test may drive although they are browsers or the like (the fixture chatbot runs in Edge). Never set in the app. */
  unsafeAllowExes?: string[];
  timing?: Partial<Timing>;
  pickWindow?: (ws: DesktopWindow[]) => DesktopWindow | null;
  /**
   * Starts ANOTHER instance of a program with a DevTools port (never touches a running copy). Only used by Connect, after the refusals,
   * for an allowed app whose window cannot be read any other way. Absent: nothing is ever started.
   */
  launcher?: (app: DesktopAppInfo) => Promise<{ ok: boolean; status: string; reason: string }>;
}

export interface DesktopRunOptions {
  /** Start a new chat first, only if the profile (or the registry) has the app's new-chat shortcut. */
  newChat?: boolean;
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
}

/** The directory a prompt may name when the app is allowed to change files itself. */
export interface DesktopActing {
  cwd: string | null;
}

const offersWrite = (req: HarnessModelRequest): boolean => (req.tools ?? []).some((t) => t.name === "Write");

/**
 * The prompt for a desktop app: the text-command prompt, plus how to make the commands survive a chat's markdown. An app that may not
 * change files itself (every chat app, and any app without that permission) is told to give files in its reply instead; THE-VEL writes them.
 */
export function desktopPrompt(req: HarnessModelRequest, acting: DesktopActing | null = null): string {
  return [
    "(This message comes from THE-VEL, a coding harness, through your chat window. Answer only with the reply it asks for.)",
    "Put every command inside a fenced code block, so the chat shows it exactly as written.",
    ...(acting !== null
      ? [acting.cwd !== null ? "You may create and change files yourself, only inside this folder: " + acting.cwd : "You may create and change files yourself, only inside the project folder."]
      : offersWrite(req) ? [FILE_INSTRUCTIONS] : []),
    "",
    textModePrompt(req, false, acting !== null),
  ].join("\n");
}

/** The commands in an app's reply: its named files become Write commands (unless it wrote them itself), then its `<tool_call>` blocks. */
export function desktopReply(reply: string, prompt: string, req: HarnessModelRequest, acting = false): { text: string; calls: Array<{ name: string; args: unknown }> } {
  const blocks = !acting && offersWrite(req) ? parseFileBlocks(reply) : { files: [], rest: reply };
  // Only `<tool_call>` blocks in THE-VEL's own protocol are read from the rest, and never one that is just the prompt's own example echoed back.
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
const OPEN_WAIT_MS = 60_000;

export class DesktopManager {
  private readonly lastConnect = new Map<string, NonNullable<DesktopAppView["lastConnect"]>>();
  private readonly calibrating = new Set<string>();
  private active: { id: string } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly controllers = new Set<{ id: string; ctl: AbortController }>();
  private chainCache: Promise<Array<{ pid: number; exe: string }>> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly inspections = new Map<string, DesktopInspection>();
  private readonly ways = new Map<string, NonNullable<DesktopAppView["way"]>>();

  private readonly o: DesktopManagerOptions;

  constructor(options: DesktopManagerOptions) {
    // The real driver (it comes with the app assistant), with apps kept in the background: one that raises itself is put back.
    const driver = options.assist !== undefined && appsHidden() ? keepingBehind(options.driver) : options.driver;
    this.o = { ...options, driver: refusePasswordWindows(driver, new Set((options.unsafeAllowExes ?? []).map(baseName))) };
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

  /** Whether the chat on screen is still answering an earlier request: a new one is started instead of waiting behind it. */
  private async busyChat(win: DesktopWindow): Promise<boolean> {
    return this.o.driver.snapshot(win).then((s) => looksBusy(s.nodes), () => false);
  }

  allowed(id: string): boolean {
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
    const native = (this.o.driver as { uia?: DesktopDriver }).uia ?? this.o.driver;
    const waits = this.o.assist?.settleMs !== undefined ? { settleMs: this.o.assist.settleMs, dialogMs: this.o.assist.loadMs ?? 15_000 } : {};
    const r = await this.guard(ensureOwnProject(this.o.driver, win, folder, { native, signal, onStep, ...waits }));
    if (r.state === "refused") throw new DesktopRunError("OTHER_PROJECT", (this.app(id)?.name ?? id) + " is working in " + (r.shown ?? "another folder") + " and could not be moved to " + folder + "; nothing was sent (open that folder in the app and try again)");
    return r.state === "switched";
  }

  /** The user's grant. Turning it off also stops anything running on that app and forgets nothing else. */
  setAllowed(id: string, on: boolean): void {
    if (this.app(id) === undefined) throw new Error("Not a desktop app THE-VEL knows: " + id);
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
  isReady(id: string): boolean {
    return this.o.driver.supported().ok && this.allowed(id) && this.o.profiles.get(id) !== null && this.app(id) !== undefined;
  }

  /** The apps the router may offer right now (granted and connected). Starts nothing. */
  readyApps(): Array<{ id: string; name: string; way?: DesktopWayName; models?: AppModel[] }> {
    return this.o.apps().filter((a) => this.isReady(a.id)).map((a) => {
      const way = this.ways.get(a.id)?.way ?? this.o.profiles.get(a.id)?.way;
      const models = this.modelsOf(a.id);
      return { id: a.id, name: a.name, ...(way !== undefined ? { way } : {}), ...(models.length > 0 ? { models } : {}) };
    });
  }

  /** Whether a prompt may open this app and connect it now. Starts nothing. */
  isOpenable(id: string): boolean {
    const app = this.app(id);
    if (this.o.onDemand?.() !== true || app === undefined || app.installed !== true || !this.allowed(id) || !this.o.driver.supported().ok) return false;
    if (this.o.profiles.get(id) !== null) return false;
    if (HOST_APP_IDS.has(id)) return false;
    const exe = baseName(app.exe ?? app.desktop.exe ?? "");
    if (exe !== "" && (DENIED_EXES.has(exe) || DENIED_PATTERN.test(exe)) && !(this.o.unsafeAllowExes ?? []).map(baseName).includes(exe)) return false;
    // A closed app has to be startable.
    if (!app.running && (this.o.launcher === undefined || app.path == null)) return false;
    // One that just failed (signed out, no message box...) is left alone for a while, so prompts don't keep opening it.
    const last = this.lastConnect.get(id);
    return last === undefined || last.ok || last.status === "stopped" || Date.now() - last.at >= (last.status === "not-inspectable" ? UNREADABLE_RETRY_MS : ON_DEMAND_RETRY_MS);
  }

  /** Installed apps the router may open and connect when a prompt needs them. */
  openableApps(): Array<{ id: string; name: string }> {
    return this.o.apps().filter((a) => this.isOpenable(a.id)).map((a) => ({ id: a.id, name: a.name }));
  }

  /** After a start: waits until the app shows a window (an app opens its debugging port before its window). */
  private async waitForWindow(id: string, signal: AbortSignal): Promise<{ win: DesktopWindow; exe: string }> {
    const deadline = Date.now() + (this.o.openWaitMs ?? OPEN_WAIT_MS);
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
    try {
      return await this.windowFor(id);
    } catch (e) {
      const app = this.app(id);
      if (!(e instanceof DesktopRunError) || e.code !== "NOT_RUNNING" || this.o.launcher === undefined || app === undefined) throw e;
      const l = await this.o.launcher(app);
      if (!l.ok) throw new DesktopRunError("NOT_RUNNING", e.message + " (starting it failed: " + l.reason + ")");
      return this.waitForWindow(id, signal);
    }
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
      ungranted: "switched off by you (Allow desktop control, or this app): THE-VEL will not touch it",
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
  private exclusive<T>(id: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    const entry = { id, ctl };
    this.controllers.add(entry);
    if (signal !== undefined) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener("abort", () => ctl.abort(), { once: true });
    }
    const run = async (): Promise<T> => {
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

  /** Throws when this program must not be driven. `windows` are the candidates about to be used. */
  async assertDrivable(id: string, exe: string, windows: DesktopWindow[]): Promise<void> {
    const base = baseName(exe);
    if (HOST_APP_IDS.has(id)) throw new DesktopRunError("REFUSED", "refused: " + id + " hosts Claude Code sessions (it can be a host of THE-VEL); use its MCP-worker way instead");
    if ((DENIED_EXES.has(base) || DENIED_PATTERN.test(base)) && !(this.o.unsafeAllowExes ?? []).map(baseName).includes(base)) throw new DesktopRunError("REFUSED", "refused: " + exe + " is a terminal, a browser or the shell, or another program that holds code, passwords, mail or system settings; THE-VEL never types into those");
    const chain = await this.chain();
    const pids = new Set(chain.map((c) => c.pid));
    const names = new Set(chain.map((c) => baseName(c.exe)));
    if (names.has(base) || windows.some((w) => pids.has(w.pid))) throw new DesktopRunError("REFUSED", "refused: " + exe + " is part of the process chain that runs THE-VEL itself (" + chain.map((c) => c.exe).join(" > ") + ")");
  }

  private exeOf(id: string): string {
    const exe = this.o.profiles.get(id)?.exe ?? this.app(id)?.exe ?? this.app(id)?.desktop.exe ?? null;
    if (exe === null || exe === "") throw new DesktopRunError("NOT_FOUND", "the program's file name is unknown; scan the system first");
    return exe.replace(/^.*[\\/]/, "");
  }

  /** The window to use, after every refusal. */
  async windowFor(id: string): Promise<{ win: DesktopWindow; exe: string }> {
    const exe = this.exeOf(id);
    // Refused before any look: listing windows over DevTools already attaches to the program's debugging port.
    await this.assertDrivable(id, exe, []);
    const windows = await this.guard(this.o.driver.listWindows({ exe }));
    await this.assertDrivable(id, exe, windows);
    const win = (this.o.pickWindow ?? chooseWindow)(windows);
    if (win === null) throw new DesktopRunError("NOT_RUNNING", "not running: no visible window of " + exe + " (start the app and sign in)");
    this.noteWay(id, win);
    return { win, exe };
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
      return work(win, s);
    });
  }

  updateProfile(id: string, patch: Partial<DesktopProfile>): void {
    this.o.profiles.update(id, patch);
  }

  // ---------- inspect (read-only) ----------

  /**
   * Looks at the app's window without touching it: the window list and ONE accessibility snapshot. Nothing is typed, clicked, focused or
   * invoked and the window is not brought forward. It still needs the user's consent for that app (the same switch Connect uses), and
   * every refusal of a routed prompt applies (host app, terminals, browsers, THE-VEL's own process chain). Returns null when the
   * app is not allowed (so consent-less callers learn nothing about the user's windows).
   */
  async inspect(id: string, signal?: AbortSignal): Promise<DesktopInspection | null> {
    if (this.app(id) === undefined) throw new Error("Not a desktop app THE-VEL knows: " + id);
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
  async connect(id: string, opts: { signal?: AbortSignal; onStage?: (s: Stage) => void; onProgress?: (line: string) => void } = {}): Promise<CalibrationResult> {
    const first = await this.connectOnce(id, opts);
    const app = this.app(id);
    // Easiest way first: nothing worked through the window as it is (not running, or UI Automation sees nothing). One more try, with a
    // debuggable instance of the program started next to the user's own (never killing it). Only after the same refusals as any run.
    if (!first.ok && (first.status === "not-running" || first.status === "not-inspectable") && this.o.launcher !== undefined && app !== undefined && this.allowed(id) && !opts.signal?.aborted) {
      const exe = this.o.profiles.get(id)?.exe ?? app.exe ?? app.desktop.exe ?? null;
      try {
        if (exe !== null) await this.assertDrivable(id, exe, []);
        const l = await this.o.launcher(app);
        if (l.ok) {
          await this.exclusive(id, opts.signal, (s) => this.waitForWindow(id, s)).catch(() => undefined);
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

  private async connectOnce(id: string, opts: { signal?: AbortSignal; onStage?: (s: Stage) => void; onProgress?: (line: string) => void } = {}): Promise<CalibrationResult> {
    const app = this.app(id);
    if (app === undefined) throw new Error("Not a desktop app THE-VEL knows: " + id);
    const support = this.o.driver.supported();
    const fail = (status: CalibrationResult["status"], reason: string): CalibrationResult => ({ ok: false, status, reason, stages: [], at: Date.now() });
    let result: CalibrationResult;
    if (!support.ok) return fail("unsupported", support.reason);
    else if (!this.allowed(id)) return fail("failed", "switched off by you (Allow desktop control, or this app's own switch): nothing was done");
    else {
      this.calibrating.add(id);
      this.changed();
      try {
        result = await this.exclusive(id, opts.signal, async (signal) => {
          try {
            const { win, exe } = await this.windowFor(id);
            const assist = this.o.assist;
            if (this.o.onDemand?.() === true && assist !== undefined) {
              await unblockApp(this.o.driver, win, { folder: () => assist.folder(id), ...(assist.choose !== undefined ? { choose: assist.choose } : {}), ...(assist.loadMs !== undefined ? { loadMs: assist.loadMs } : {}), ...(assist.settleMs !== undefined ? { settleMs: assist.settleMs } : {}), native: (this.o.driver as { uia?: DesktopDriver }).uia ?? this.o.driver, signal, onStep: (detail) => opts.onStage?.({ stage: "app assistant", ok: true, detail, ms: 0 }) }).catch(() => false);
            }
            const folder = assist?.folder(id) ?? null;
            // With automatic connections the test message goes into a chat of its own, not into whatever the user has open.
            let marker: string | null = null;
            if (this.o.onDemand?.() === true) {
              const keep = this.o.profiles.get(id);
              // A just-started app draws its controls late: choosing a chat before they are there would leave the user's chat open.
              await readyWindow(this.o.driver, win, signal).catch(() => undefined);
              const chat = await ensureHarnessChat(this.o.driver, win, keep?.chat ?? null, { newChatShortcut: app.desktop.newChatShortcut ?? null, ...(keep?.newChatButton !== undefined ? { newChatHint: keep.newChatButton } : {}), settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: (await this.busyChat(win)) || (this.worksOnFiles(id) && keep?.chat !== undefined && keep.chat.folder !== folder) }).catch(() => null);
              if (chat?.state === "kept" || chat?.state === "reopened") marker = keep?.chat?.marker ?? null;
              else if (chat?.state === "current" && (keep?.chat !== undefined || chat.occupied === true)) {
                // Try shortcut to start a clean new chat before failing
                const fallbackShortcut = app.desktop.newChatShortcut ?? "ctrl+shift+o";
                await this.o.driver.press(win, fallbackShortcut).catch(() => undefined);
                await new Promise<void>((r) => setTimeout(r, 1200));
                marker = newMarker();
              }
              // A new chat, or the app's empty start screen when it has no control for one: from now on it is THE-VEL's.
              else if (chat !== null) marker = newMarker();
            }
            if ((await this.keepOwnProject(id, win, folder, signal, (detail) => opts.onStage?.({ stage: "own project", ok: true, detail, ms: 0 }))) && this.o.onDemand?.() === true) {
              // Choosing a project can reopen an old chat of it: a new one is started there.
              await ensureHarnessChat(this.o.driver, win, null, { newChatShortcut: app.desktop.newChatShortcut ?? null, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: true }).catch(() => null);
              marker ??= newMarker();
            }
            const done = await calibrate(this.o.driver, { id, exe, newChatShortcut: app.desktop.newChatShortcut ?? null }, { signal, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}), pickWindow: () => win, keepBehind: this.keptBehind(win), ...(marker !== null ? { marker } : {}), ...(opts.onStage !== undefined ? { onStage: opts.onStage } : {}), ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}) });
            // Which folder the chat was made in, so a chat of another folder is not continued later.
            if (this.worksOnFiles(id) && folder !== null && done.profile?.chat !== undefined) done.profile.chat = { ...done.profile.chat, folder };
            return done;
          } catch (e) {
            const code = e instanceof DesktopRunError ? e.code : "ERROR";
            return fail(code === "NOT_RUNNING" ? "not-running" : code === "STOPPED" ? "stopped" : "failed", (e as Error).message);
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
      this.o.profiles.set({ ...result.profile, ...(this.ways.get(id) !== undefined ? { way: this.ways.get(id)!.way } : {}), ...(keep?.modelPicker !== undefined ? { modelPicker: keep.modelPicker } : {}), ...(keep?.effortControl !== undefined ? { effortControl: keep.effortControl } : {}), ...(keep?.models !== undefined ? { models: keep.models } : {}),...(keep?.newChatButton !== undefined ? { newChatButton: keep.newChatButton } : {}), ...(keep?.chat !== undefined && result.profile.chat === undefined ? { chat: keep.chat } : {}) });
    }
    this.lastConnect.set(id, { ok: result.ok, status: result.status, reason: result.reason, at: result.at, stages: result.stages });
    this.changed();
    // With automatic connections the app's model list is read too (the picker is opened and closed; nothing is chosen). Never fatal.
    if (result.ok && this.o.onDemand?.() === true && opts.signal?.aborted !== true) await makeControl(this, id).listModels(opts.signal !== undefined ? { signal: opts.signal } : {}).catch(() => undefined);
    return result;
  }

  // ---------- a routed prompt ----------

  /** How the last human-like run of each app went (mode, failure cause), for the record and the report. */
  readonly lastHumanLike = new Map<string, { at: number; ok: boolean; mode: HumanLikeMode | null; failure?: HumanLikeFailure; detail: string; foregroundRestored: boolean | null; clipboardRestored: boolean; readVia: HumanLikeResult["readVia"] }>();

  /**
   * The last resort: launch (when a launcher is configured and the app is not running) or find the window, then operate it like a person.
   * Same switch, same refusals (terminals, browsers, the app that hosts THE-VEL) and same lock as every other run. Never closes a window.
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
        // Operating it like a person needs the window in front.
        if (this.keptBehind(found.win)) throw new DesktopRunError("REFUSED", "this app can only be operated with its window in front, and apps are kept in the background; nothing was sent");
        await this.keepOwnProject(id, found.win, this.o.assist?.folder(id) ?? null, s, () => undefined);
        return humanLikeAsk(this.o.driver, found.win, prompt, { signal: s, assertDrivable: (w) => this.assertDrivable(id, found.exe, [w]), ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
      });
    } catch (e) {
      const code = e instanceof DesktopRunError ? e.code : "ERROR";
      result = refuse(code === "NOT_RUNNING" || code === "NOT_FOUND" ? "no-input-found" : code === "REFUSED" ? "refused" : code === "STOPPED" ? "stopped" : "error", (e as Error).message);
    }
    this.lastHumanLike.set(id, { at: Date.now(), ok: result.ok, mode: result.mode, ...(result.failure !== undefined ? { failure: result.failure } : {}), detail: result.detail, foregroundRestored: result.foregroundRestored, clipboardRestored: result.clipboardRestored, readVia: result.readVia });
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

  /** One step of the app as a model: provider events THE-VEL's loop understands. */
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
    if (this.isOpenable(id)) {
      // Said as it happens: opening and testing an app takes minutes on a slow start, and the router stops a step that stays silent.
      const opening = this.app(id)?.name ?? id;
      yield { type: "thinking-delta", text: "Opening " + opening + " and connecting it\u2026\n" };
      const said: string[] = [];
      const started = Date.now();
      const connecting = this.connect(id, { signal, onStage: (s) => said.push(s.stage + (s.ok ? "" : " did not work")), onProgress: (line) => said.push(line) });
      yield* relay(connecting, said, opening, () => "still connecting (" + Math.round((Date.now() - started) / 1000) + " s)");
      const connected = await connecting;
      if (signal.aborted) return;
      if (!connected.ok) {
        yield { type: "error", error: { kind: "invalid_request", detail: id + " could not be connected: " + connected.reason } };
        return;
      }
    }
    const profile = this.o.profiles.get(id);
    if (profile === null) {
      yield { type: "error", error: { kind: "invalid_request", detail: id + " is not connected yet (press Connect in Routing > Apps); nothing was sent" } };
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
    // The prompt as it is really sent: a new chat of THE-VEL's gets its marker as the first line.
    let prompt = asked;
    let reply: string;
    const name = this.app(id)?.name ?? id;
    // What the app is doing, said as it happens: the work below runs while these lines are passed on.
    const progress: string[] = [];
    let answeredModel: string | null = null;
    try {
      const work = this.exclusive(id, signal, async (s) => {
        // A connected app the user has closed is started again.
        const { win } = this.o.onDemand?.() === true ? await this.openWindow(id, s) : await this.windowFor(id);
        const ownChat = this.o.onDemand?.() === true;
        const shortcut = profile.newChatShortcut ?? this.app(id)?.desktop.newChatShortcut ?? null;
        let marker = profile.chat?.marker ?? null;
        // The folder the app is to be in: the task's own when it may change files there, else the harness's folder for it.
        const folder = acting?.cwd ?? this.o.assist?.folder(id) ?? null;
        const otherFolder = this.worksOnFiles(id) && folder !== null && profile.chat !== undefined && profile.chat.folder !== folder;
        if (ownChat) {
          await readyWindow(this.o.driver, win, s);
          const chat = await ensureHarnessChat(this.o.driver, win, profile.chat ?? null, { newChatShortcut: shortcut, ...(profile.newChatButton !== undefined ? { newChatHint: profile.newChatButton } : {}), settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: opts.newChat === true || otherFolder || (await this.busyChat(win)) });
          if (chat.state === "new") {
            marker = newMarker();
            progress.push("started a new chat for UNIVERSAL-HARNESS");
          } else if (chat.state === "current") {
            if (profile.chat !== undefined || chat.occupied === true) {
              const fallbackShortcut = shortcut ?? "ctrl+shift+o";
              await this.o.driver.press(win, fallbackShortcut).catch(() => undefined);
              await new Promise<void>((r) => setTimeout(r, 1200));
              marker = newMarker();
              progress.push("started a fresh chat session for UNIVERSAL-HARNESS");
            } else {
              marker = newMarker();
              progress.push("no new-chat control found: using the app's empty chat");
            }
          } else progress.push("continuing the UNIVERSAL-HARNESS chat");
          // Every message starts with the chat's marker, so the chat is recognised however long it gets.
          if (marker !== null) prompt = marker + "\n" + asked;
        }
        if ((await this.keepOwnProject(id, win, folder, s, (line) => progress.push(line))) && ownChat) {
          // Choosing a project can reopen an old chat of it: a new one is started there.
          await ensureHarnessChat(this.o.driver, win, null, { newChatShortcut: shortcut, settleMs: this.o.timing?.settleMs ?? 1200, ...(folder !== null ? { folder } : {}), fresh: true }).catch(() => null);
          marker = newMarker();
          prompt = marker + "\n" + asked;
        }
        if (opts.model !== undefined || opts.effort !== undefined) {
          // A choice that cannot be verified leaves the app's own model in place, and says so.
          const chosen = await makeControl(this, id).selectIn(win, s, { ...(opts.model !== undefined ? { model: opts.model } : {}), ...(opts.effort !== undefined ? { effort: opts.effort } : {}) })
            .catch((e: unknown) => { if (s.aborted) throw e; return { ok: false, selected: null, effort: null, note: (e as Error).message }; });
          if (chosen.ok) answeredModel = chosen.selected;
          progress.push(chosen.ok ? "model " + (chosen.selected ?? "(the app's own)") + (chosen.effort !== null ? ", effort " + chosen.effort : "") : "could not choose " + [opts.model, opts.effort].filter(Boolean).join(" / ") + " (" + (chosen.note ?? "not verified") + "); using the app's own");
        }
        // An app with a mode switch by its message box: the local model picks the mode for this request.
        const pick = this.o.assist?.pick;
        if (pick !== undefined) {
          const mode = await chooseMode(this.o.driver, win, asked, pick).catch(() => null);
          if (mode !== null) progress.push("mode " + mode);
        }
        const learned = await converse(this.o.driver, win, prompt, { signal: s, profile, keepBehind: this.keptBehind(win), onProgress: (line) => progress.push(line), newChatShortcut: !ownChat && opts.newChat === true ? shortcut : null, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
        // What worked this time is kept (a send way that changed, a new quiet period, the chat to come back to).
        this.o.profiles.update(id, { insert: learned.insert, send: learned.send, quietMs: learned.quietMs, verifiedAt: Date.now(), ...(win.version !== "" ? { appVersion: win.version } : {}), ...(ownChat && marker !== null ? { chat: { ...chatMemory(marker), ...(this.worksOnFiles(id) && folder !== null ? { folder } : {}) } } : {}) });
        return learned.reply;
      });
      const started = Date.now();
      yield* relay(work, progress, name, () => "working (" + Math.round((Date.now() - started) / 1000) + " s)");
      reply = await work;
    } catch (e) {
      if (signal.aborted) return;
      const err = e instanceof DesktopRunError ? e : new DesktopRunError("ERROR", (e as Error).message);
      this.lastConnect.set(id, { ok: false, status: err.code === "NOT_INSPECTABLE" ? "not-inspectable" : err.code === "NOT_RUNNING" ? "not-running" : "failed", reason: err.message, at: Date.now(), stages: [] });
      yield { type: "error", error: { kind: err.code === "TIMEOUT" || err.code === "NO_REPLY" ? "network" : "invalid_request", detail: err.message } };
      return;
    }
    this.titles.delete(id);
    yield { type: "answered-by", appId: id, modelId: answeredModel, transport: "DESKTOP", modelSource: "requested" };
    const { text, calls } = desktopReply(reply, prompt, req, acting !== null);
    if (text === "" && calls.length === 0) {
      yield { type: "error", error: { kind: "network", detail: "no usable answer in " + id + "'s window" } };
      return;
    }
    if (text !== "") yield { type: "text-delta", text };
    for (const call of calls) yield { type: "tool-call", id: "desk_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
    yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
  }
}
