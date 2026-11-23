/**
 * Desktop apps as models: the DESKTOP transport. A chatbot or desktop agent app is driven through the accessibility API
 * (driver.ts) as a plain thinker: THE-VEL sends the same text-command prompt a CLI agent gets, reads the reply, and takes only
 * `<tool_call>` blocks from it. The app never touches a file; THE-VEL's permission engine runs every command.
 *
 * Safety, all enforced here and in the driver (docs/engineering/DESKTOP_AGENTS.md):
 *  - nothing is driven until the user allowed that app, and then only by Connect or by a routed prompt that picked it;
 *  - never at start-up, never from the CLI connection ladder (this module has no timers and starts nothing by itself);
 *  - the app that hosts THE-VEL (its own process ancestors), Claude Desktop, terminals and browsers are refused;
 *  - one run at a time over the whole screen (there is one foreground window), a stop control, hard timeouts;
 *  - what the app writes is untrusted data.
 */
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { parseReply, textModePrompt } from "../cli-text.js";
import type { AppModel } from "../control.js";
import { calibrate, converse, DesktopRunError, type CalibrationResult, type Stage, type Timing } from "./calibrate.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow } from "./driver.js";
import { chooseWindow, withoutEchoedCalls } from "./heuristics.js";
import { inspectSnapshot, notRunningInspection, type DesktopInspection } from "./inspect.js";
import type { DesktopProfile, ProfileStore } from "./profiles.js";

/** The data an app's registry entry may carry for this transport (app-registry.json `desktop`). Every field is optional. */
export interface RegistryDesktop {
  /** The program's file name when the scan's path is not it (a packaged app). */
  exe?: string;
  /** A shortcut that starts a new chat, only if it was checked on a real install. */
  newChatShortcut?: string;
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
}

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
}

/** The connectability a desktop state and the last inspection add up to. */
export function desktopConnectability(state: DesktopState, inspection: DesktopInspection | null): DesktopAppView["connectability"] {
  switch (state) {
    case "ready": case "running": return "CONNECTED";
    case "not-inspectable": case "not-installed": case "unsupported": return "UNCONNECTABLE";
    case "ungranted": return inspection?.connectability === "UNCONNECTABLE" ? "UNCONNECTABLE" : "NEEDS_CONSENT";
    case "failed": return "NEEDS_ATTENTION";
    default: return inspection?.connectability ?? "UNKNOWN";
  }
}

export const GRANT_TEXT = "Brings the app's window to the front and types into it.";

/** Never driven: they host or contain THE-VEL, or they are where the user types commands and browses. */
const HOST_APP_IDS = new Set(["claude"]);
const DENIED_EXES = new Set(["cmd", "powershell", "pwsh", "windowsterminal", "wt", "conhost", "openconsole", "bash", "mintty", "wsl", "alacritty", "wezterm-gui", "chrome", "msedge", "firefox", "brave", "opera", "vivaldi", "arc", "iexplore", "explorer", "claude"]);
const baseName = (exe: string) => exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();

export interface DesktopManagerOptions {
  driver: DesktopDriver;
  profiles: ProfileStore;
  grants: { allowed(appId: string): boolean; set(appId: string, on: boolean): void; consent?(): boolean; setConsent?(on: boolean): void };
  apps: () => DesktopAppInfo[];
  /** The processes above THE-VEL's server, itself first. Default: asked from the driver, once. */
  hostChain?: () => Promise<Array<{ pid: number; exe: string }>>;
  /** Programs a test may drive although they are browsers or the like (the fixture chatbot runs in Edge). Never set in the app. */
  unsafeAllowExes?: string[];
  timing?: Partial<Timing>;
  pickWindow?: (ws: DesktopWindow[]) => DesktopWindow | null;
}

export interface DesktopRunOptions {
  /** Start a new chat first, only if the profile (or the registry) has the app's new-chat shortcut. */
  newChat?: boolean;
}

/** The prompt for a chatbot: the text-command prompt, plus how to make the commands survive a chat's markdown. */
export function desktopPrompt(req: HarnessModelRequest): string {
  return [
    "(This message comes from THE-VEL, a coding harness, through your chat window. Answer only with the reply it asks for.)",
    "Put every command inside a fenced code block, so the chat shows it exactly as written.",
    "",
    textModePrompt(req),
  ].join("\n");
}

export class DesktopManager {
  private readonly lastConnect = new Map<string, NonNullable<DesktopAppView["lastConnect"]>>();
  private readonly calibrating = new Set<string>();
  private active: { id: string } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly controllers = new Set<{ id: string; ctl: AbortController }>();
  private chainCache: Promise<Array<{ pid: number; exe: string }>> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly inspections = new Map<string, DesktopInspection>();

  constructor(private readonly o: DesktopManagerOptions) {}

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

  allowed(id: string): boolean {
    return this.o.grants.allowed(id);
  }

  /** The user's grant. Turning it off also stops anything running on that app and forgets nothing else. */
  setAllowed(id: string, on: boolean): void {
    if (this.app(id) === undefined) throw new Error("Not a desktop app THE-VEL knows: " + id);
    this.o.grants.set(id, on);
    if (!on) this.stop(id);
    this.changed();
  }

  /** The global one-time consent (router setting `desktopConsent`). */
  get consent(): boolean {
    return this.o.grants.consent?.() ?? false;
  }

  setConsent(on: boolean): void {
    this.o.grants.setConsent?.(on);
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
  readyApps(): Array<{ id: string; name: string }> {
    return this.o.apps().filter((a) => this.isReady(a.id)).map((a) => ({ id: a.id, name: a.name }));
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
      ungranted: "not allowed: THE-VEL will not touch this app until you allow it",
      granted: "allowed, not connected yet: press Connect to test it with one harmless message",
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
    };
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
        this.active = { id };
        this.changed();
        const onAbort = () => this.o.driver.abort();
        ctl.signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await work(ctl.signal);
        } finally {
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
    if (DENIED_EXES.has(base) && !(this.o.unsafeAllowExes ?? []).map(baseName).includes(base)) throw new DesktopRunError("REFUSED", "refused: " + exe + " is a terminal, a browser or the shell; THE-VEL never types into those");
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
    const windows = await this.guard(this.o.driver.listWindows({ exe }));
    await this.assertDrivable(id, exe, windows);
    const win = (this.o.pickWindow ?? chooseWindow)(windows);
    if (win === null) throw new DesktopRunError("NOT_RUNNING", "not running: no visible window of " + exe + " (start the app and sign in)");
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
    this.changed();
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
      const r = await this.guard(this.o.driver.foreground(win));
      if (!r.ok) throw new DesktopRunError("FOREGROUND", "could not bring the window to the front; nothing was done");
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
  async connect(id: string, opts: { signal?: AbortSignal; onStage?: (s: Stage) => void } = {}): Promise<CalibrationResult> {
    const app = this.app(id);
    if (app === undefined) throw new Error("Not a desktop app THE-VEL knows: " + id);
    const support = this.o.driver.supported();
    const fail = (status: CalibrationResult["status"], reason: string): CalibrationResult => ({ ok: false, status, reason, stages: [], at: Date.now() });
    let result: CalibrationResult;
    if (!support.ok) return fail("unsupported", support.reason);
    else if (!this.allowed(id)) return fail("failed", "not allowed: turn the app on first (it brings the window to the front and types into it)");
    else {
      this.calibrating.add(id);
      this.changed();
      try {
        result = await this.exclusive(id, opts.signal, async (signal) => {
          try {
            const { win, exe } = await this.windowFor(id);
            return await calibrate(this.o.driver, { id, exe, newChatShortcut: app.desktop.newChatShortcut ?? null }, { signal, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}), pickWindow: () => win, ...(opts.onStage !== undefined ? { onStage: opts.onStage } : {}) });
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
      this.o.profiles.set({ ...result.profile, ...(keep?.modelPicker !== undefined ? { modelPicker: keep.modelPicker } : {}), ...(keep?.effortControl !== undefined ? { effortControl: keep.effortControl } : {}), ...(keep?.newChatButton !== undefined ? { newChatButton: keep.newChatButton } : {}) });
    }
    this.lastConnect.set(id, { ok: result.ok, status: result.status, reason: result.reason, at: result.at, stages: result.stages });
    this.changed();
    return result;
  }

  // ---------- a routed prompt ----------

  /** One step of the app as a model: provider events THE-VEL's loop understands. */
  async *stream(id: string, req: HarnessModelRequest, signal: AbortSignal, opts: DesktopRunOptions = {}): AsyncGenerator<ProviderEvent> {
    // Fail closed: an app that was not allowed or not connected is never driven.
    if (!this.allowed(id)) {
      yield { type: "error", error: { kind: "invalid_request", detail: id + " is not allowed to be driven (turn it on in Routing > Apps); nothing was sent" } };
      return;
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
    const prompt = (title !== undefined ? "Task: " + title.replace(/\s+/g, " ").slice(0, 120) + "\n" : "") + desktopPrompt(req);
    let reply: string;
    try {
      reply = await this.exclusive(id, signal, async (s) => {
        const { win } = await this.windowFor(id);
        const learned = await converse(this.o.driver, win, prompt, { signal: s, profile, newChatShortcut: opts.newChat === true ? (profile.newChatShortcut ?? this.app(id)?.desktop.newChatShortcut ?? null) : null, ...(this.o.timing !== undefined ? { timing: this.o.timing } : {}) });
        // What worked this time is kept (a send way that changed, a new quiet period).
        this.o.profiles.update(id, { insert: learned.insert, send: learned.send, quietMs: learned.quietMs, verifiedAt: Date.now(), ...(win.version !== "" ? { appVersion: win.version } : {}) });
        return learned.reply;
      });
    } catch (e) {
      if (signal.aborted) return;
      const err = e instanceof DesktopRunError ? e : new DesktopRunError("ERROR", (e as Error).message);
      this.lastConnect.set(id, { ok: false, status: err.code === "NOT_INSPECTABLE" ? "not-inspectable" : err.code === "NOT_RUNNING" ? "not-running" : "failed", reason: err.message, at: Date.now(), stages: [] });
      yield { type: "error", error: { kind: err.code === "TIMEOUT" || err.code === "NO_REPLY" ? "network" : "invalid_request", detail: err.message } };
      return;
    }
    this.titles.delete(id);
    yield { type: "answered-by", appId: id, modelId: null, transport: "DESKTOP", modelSource: "requested" };
    // Only `<tool_call>` blocks in THE-VEL's own protocol are read from what the app wrote, and never one that is just the prompt's own example echoed back.
    const { text, calls } = parseReply(withoutEchoedCalls(reply, prompt));
    if (text === "" && calls.length === 0) {
      yield { type: "error", error: { kind: "network", detail: "no usable answer in " + id + "'s window" } };
      return;
    }
    if (text !== "") yield { type: "text-delta", text };
    for (const call of calls) yield { type: "tool-call", id: "desk_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
    yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
  }
}
