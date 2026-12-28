/**
 * Operating desktop programs for an agent (the OpenClaw plugin `openclaw-plugin/desktop-apps`, the harness's own tools), in the background:
 * list the windows, ask an AI app a question, look at a window as short text, act on its controls, open a program.
 *
 * No mouse, no key and no window coming forward: every step goes to the control itself (UI Automation patterns, or the page over DevTools).
 * The manager's lock, consent switch and refusals hold for every call. A step that would send, buy, delete, sign in, accept or close is
 * left to the user, whatever the agent was told by something it read on the screen.
 */
import { isProgramOf } from "../../same-name.js";
import path from "node:path";
import { isCdpWindow } from "./cdp-driver.js";
import { DesktopRunError } from "./calibrate.js";
import type { DesktopManager } from "./desktop-agent.js";
import type { DesktopDriver, DesktopWindow, UiaNode, WindowSnapshot } from "./driver.js";

export interface OperatedWindow { window: string; program: string; title: string; minimized?: boolean; app?: string }
export interface OperatedApp { app: string; name: string; state: "ready" | "can be opened" }

export type Step =
  | { do: "click" | "open" | "close" | "clear"; target: string }
  | { do: "type"; target: string; text: string }
  | { do: "scroll"; target?: string; direction?: "up" | "down" }
  | { do: "wait"; seconds?: number };

export interface View { window: string; title: string; controls: string[]; text: string[]; note?: string }
export interface LookOptions { find?: string; max?: number; signal?: AbortSignal }

/** Left to the user in any program: it reaches other people, costs money, cannot be undone, or is a decision only they can make. */
const USERS_OWN = /(^|[^a-z])(send|post|publish|tweet|share|submit|reply all|call|buy|pay|purchase|order|checkout|transfer|donate|subscribe|upgrade|delete|erase|empty|format|uninstall|install|discard|don.?t save|overwrite|replace all|factory reset|reset|sign ?(in|out|up)|log ?(in|out|on|off)|accept|agree|authori[sz]e|allow|grant|approve|exit|quit|shut ?down|restart)([^a-z]|$)/i;
/** Programs that change the computer itself or hold its secrets, on top of the manager's own list (terminals, browsers, password managers, mail). */
const SYSTEM_PROGRAM = /^(systemsettings|control|msiexec|consent|credentialuibroker|logonui|lockapp|securityhealth\w*|sechealthui|winstore\.app|applicationframehost|rundll32|dllhost|gpedit|services|secpol|certmgr|vmconnect|optionalfeatures|computerdefaults|useraccountcontrolsettings|.*(setup|install|uninst|updater?).*)$/i;
const TITLED = /^(settings|windows security|microsoft store|user account control)$/i;

const ACTS = new Set(["Button", "MenuItem", "Hyperlink", "TabItem", "ListItem", "SplitButton", "RadioButton", "CheckBox", "TreeItem", "ComboBox"]);
const WRITES = new Set(["Edit", "ComboBox", "Document"]);
/** The frame every window has; not worth a line in each look. */
const FRAME = new Set(["Minimize", "Maximize", "Restore", "System"]);
const programOf = (w: DesktopWindow): string => path.win32.basename(w.exePath).replace(/\.exe$/i, "");
const clean = (s: string, most: number): string => { const t = s.replace(/\s+/g, " ").trim(); return t.length > most ? t.slice(0, most).trimEnd() + "\u2026" : t; };

export interface OperatorOptions {
  /** Starts an installed program out of sight; names come from the Start Menu. */
  programs?: () => Promise<Array<{ name: string; file: string }>>;
  start?: (file: string) => Promise<{ ok: boolean; reason: string }>;
  settleMs?: number;
}

/** The harness's chat in an app is used again for this long and for this many questions, then a new one is started. */
const CHAT_MS = 15 * 60_000;
const CHAT_QUESTIONS = 12;

export class DesktopOperator {
  /** Control names stay the same between looks: window → what the control is → e1, e2, … */
  private readonly refs = new Map<string, Map<string, string>>();
  private readonly speed = new Map<string, number>();
  /** The harness's chat in each app: when it was last used and how many questions it holds. Going on in it is seconds faster. */
  private readonly chats = new Map<string, { at: number; asked: number }>();

  constructor(private readonly manager: DesktopManager, private readonly opts: OperatorOptions = {}) {}

  private get driver(): DesktopDriver { return this.manager.driver; }

  private appOf(w: DesktopWindow): string | undefined {
    const name = path.win32.basename(w.exePath).toLowerCase();
    // Two apps can share a file name: the one at this very path first.
    const all = this.manager.view().filter((a) => a.exe !== null && path.win32.basename(a.exe).toLowerCase() === name);
    if (all.length > 1) return all.find((a) => { const p = this.manager.app(a.id)?.path; return p != null && isProgramOf(w.exePath, p); })?.id;
    return this.manager.view().find((a) => a.exe !== null && path.win32.basename(a.exe).toLowerCase() === name)?.id;
  }

  /** Why this window is not operated, or null. */
  private async refusal(w: DesktopWindow): Promise<string | null> {
    if (w.exePath === "") return "its program cannot be told (it may run as administrator)";
    const program = programOf(w);
    if (SYSTEM_PROGRAM.test(program) && !(program.toLowerCase() === "applicationframehost" && !TITLED.test(w.title.trim()))) return program + " changes the computer itself";
    const app = this.appOf(w);
    if (app !== undefined && !this.manager.allowed(app)) return app + " is switched off by the user";
    if (app !== undefined && this.manager.chatOnly(app) !== undefined) return app + " also holds the user's own work, so only its chat is used: ask it a question instead";
    return this.manager.assertDrivable(app ?? "window:" + w.hwnd, w.exePath, [w]).then(() => null, (e: Error) => e.message.replace(/^refused: /, ""));
  }

  private assertOn(): void {
    if (!this.manager.consent) throw new DesktopRunError("NOT_ALLOWED", "desktop control is switched off (Settings > Routing: Allow desktop control)");
    const support = this.driver.supported();
    if (!support.ok) throw new DesktopRunError("UNSUPPORTED", support.reason);
  }

  async list(): Promise<{ apps: OperatedApp[]; windows: OperatedWindow[]; leftAlone: number }> {
    this.assertOn();
    const ready = this.manager.readyApps();
    const apps: OperatedApp[] = [
      ...ready.map((a) => ({ app: a.id, name: a.name, state: "ready" as const })).sort((a, b) => (this.speed.get(a.app) ?? 1e9) - (this.speed.get(b.app) ?? 1e9)),
      ...this.manager.openableApps().filter((a) => !ready.some((r) => r.id === a.id)).map((a) => ({ app: a.id, name: a.name, state: "can be opened" as const })),
    ];
    const windows: OperatedWindow[] = [];
    let leftAlone = 0;
    for (const w of (await this.driver.listAll?.()) ?? []) {
      if (w.title.trim() === "") continue;
      if ((await this.refusal(w)) !== null) { leftAlone++; continue; }
      const app = this.appOf(w);
      windows.push({ window: String(w.hwnd), program: programOf(w), title: clean(w.title, 100), ...(w.minimized === true ? { minimized: true } : {}), ...(app !== undefined ? { app } : {}) });
    }
    return { apps, windows, leftAlone };
  }

  /** Asks an AI app; without one, the ready app that answered fastest so far, and the next one when that gives no answer. */
  async ask(input: { app?: string; question: string; newChat?: boolean; signal?: AbortSignal }): Promise<{ app: string; answer: string; seconds: number; steps: string[] }> {
    this.assertOn();
    if (input.app !== undefined) return this.askOne(this.appId(input.app), input, true);
    const rank = (a: string) => this.speed.get(a) ?? 1e9;
    const order = [...new Set([...this.manager.readyApps().map((a) => a.id).sort((a, b) => rank(a) - rank(b)), ...this.manager.openableApps().map((a) => a.id)])].slice(0, 3);
    if (order.length === 0) throw new DesktopRunError("NOT_FOUND", "no AI app is connected or can be opened");
    const failed: string[] = [];
    for (const app of order) {
      try {
        return await this.askOne(app, input);
      } catch (e) {
        if (input.signal?.aborted === true) throw e;
        failed.push((e as Error).message);
      }
    }
    throw new DesktopRunError("FAILED", failed.join("; "));
  }

  private async askOne(app: string, input: { question: string; newChat?: boolean; signal?: AbortSignal }, named = false): Promise<{ app: string; answer: string; seconds: number; steps: string[] }> {
    const chat = this.chats.get(app);
    const goOn = chat !== undefined && Date.now() - chat.at < CHAT_MS && chat.asked < CHAT_QUESTIONS;
    const newChat = input.newChat ?? !goOn;
    const started = Date.now();
    let answer = "";
    /** What was done and when, to see where a slow answer lost its time. */
    const steps: string[] = [];
    const req = { model: app, system: "", tools: [], messages: [{ id: "ask-" + started, role: "user" as const, blocks: [{ kind: "text" as const, text: input.question }] }] };
    for await (const e of this.manager.stream(app, req, input.signal ?? new AbortController().signal, { newChat, named })) {
      if (e.type === "text-delta") answer += e.text;
      if (e.type === "thinking-delta" && e.text.trim() !== "" && steps.length < 60) steps.push(((Date.now() - started) / 1000).toFixed(1) + " s " + clean(e.text, 160));
      if (e.type === "error") throw new DesktopRunError("FAILED", app + ": " + e.error.detail);
    }
    if (answer.trim() === "") throw new DesktopRunError("FAILED", app + " gave no answer");
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    this.speed.set(app, seconds);
    this.chats.set(app, { at: Date.now(), asked: newChat ? 1 : (chat?.asked ?? 0) + 1 });
    return { app, answer: answer.trim(), seconds, steps };
  }

  /** By id or by the name the user sees. */
  private appId(said: string): string {
    const want = said.trim().toLowerCase();
    const all = this.manager.view();
    const hit = all.find((a) => a.id.toLowerCase() === want) ?? all.find((a) => a.name.toLowerCase() === want) ?? all.find((a) => a.name.toLowerCase().includes(want));
    if (hit === undefined) throw new DesktopRunError("NOT_FOUND", "no AI app called " + JSON.stringify(said) + "; there are: " + all.filter((a) => a.installed !== false).map((a) => a.id).join(", "));
    return hit.id;
  }

  private async windowOf(target: string): Promise<DesktopWindow> {
    const want = target.trim().toLowerCase();
    // An AI app by its id: the way the manager reaches it (its page over DevTools where there is one).
    if (this.manager.app(target) !== undefined) return (await this.manager.windowFor(target)).win;
    const all = ((await this.driver.listAll?.()) ?? []).filter((w) => w.title.trim() !== "");
    const byId = all.filter((w) => String(w.hwnd) === want);
    const byName = byId.length > 0 ? byId : all.filter((w) => programOf(w).toLowerCase() === want || w.title.toLowerCase() === want);
    const found = byName.length > 0 ? byName : all.filter((w) => w.title.toLowerCase().includes(want));
    if (found.length === 0) throw new DesktopRunError("NOT_FOUND", "no open window matches " + JSON.stringify(target));
    if (found.length > 1) throw new DesktopRunError("AMBIGUOUS", JSON.stringify(target) + " matches " + found.length + " windows: " + found.slice(0, 6).map((w) => w.hwnd + " " + clean(w.title, 60)).join("; ") + ". Use the number.");
    return found[0]!;
  }

  private async on<T>(target: string, signal: AbortSignal | undefined, work: (w: DesktopWindow, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertOn();
    const w = await this.windowOf(target);
    const why = await this.refusal(w);
    if (why !== null) throw new DesktopRunError("REFUSED", "this window is not operated: " + why);
    return this.manager.operate(this.appOf(w) ?? "window:" + w.hwnd, signal, (s) => work(w, s));
  }

  private async snap(w: DesktopWindow): Promise<WindowSnapshot> {
    let s = await this.driver.snapshot(w);
    // A Chromium window builds its tree on the first request.
    if (s.nodes.length < 4 && this.driver.wakeAccessibility !== undefined && !isCdpWindow(w)) {
      await this.driver.wakeAccessibility(w).catch(() => undefined);
      await pause(400);
      s = await this.driver.snapshot(w);
    }
    if (s.nodes.some((n) => /^SystemSettings_/.test(n.automationId))) throw new DesktopRunError("REFUSED", "this window is not operated: it is the Windows settings");
    return s;
  }

  /** Each control with a name that stays the same while the control is there. */
  private named(w: DesktopWindow, s: WindowSnapshot): Array<{ ref: string; node: UiaNode }> {
    const key = String(w.hwnd);
    let known = this.refs.get(key);
    if (known === undefined) this.refs.set(key, (known = new Map()));
    const count = new Map<string, number>();
    return s.nodes.filter((n) => !FRAME.has(n.name.trim())).filter((n) => ACTS.has(n.type) || (WRITES.has(n.type) && n.readOnly !== true) || (n.patterns ?? []).some((p) => p === "invoke" || p === "toggle" || p === "expand")).map((node) => {
      const what = node.type + "|" + (WRITES.has(node.type) ? "" : node.name) + "|" + node.automationId;
      const nth = (count.get(what) ?? 0) + 1;
      count.set(what, nth);
      const id = what + "|" + nth;
      let ref = known.get(id);
      if (ref === undefined) known.set(id, (ref = "e" + (known.size + 1)));
      return { ref, node };
    });
  }

  private view(w: DesktopWindow, s: WindowSnapshot, o: LookOptions, note?: string): View {
    const most = Math.min(Math.max(o.max ?? 80, 10), 300);
    const want = o.find?.trim().toLowerCase() ?? "";
    const fits = (n: UiaNode): boolean => (want === "" ? !n.offscreen : (n.name + " " + (n.value ?? "") + " " + n.type).toLowerCase().includes(want));
    const named = this.named(w, s);
    const controls = named.filter(({ node }) => fits(node) && (node.name.trim() !== "" || WRITES.has(node.type))).map(({ ref, node: n }) => {
      const state = [n.enabled ? "" : "off", n.toggled === true ? "checked" : "", n.selected === true ? "selected" : "", n.expanded === true ? "open" : ""].filter((x) => x !== "");
      return ref + " " + n.type + " " + JSON.stringify(clean(n.name, 80)) + (WRITES.has(n.type) && (n.value ?? "") !== "" ? " = " + JSON.stringify(clean(n.value!, 200)) : "") + (state.length > 0 ? " (" + state.join(", ") + ")" : "");
    });
    const names = new Set(named.map(({ node }) => node.name.trim()));
    const text = [...new Set(s.nodes.filter((n) => (n.type === "Text" || n.type === "Document" || n.type === "DataItem") && fits(n) && !names.has(n.name.trim())).map((n) => clean(n.type === "Document" && (n.value ?? "") !== "" ? n.value! : n.name, 400)).filter((t) => t !== ""))];
    const cut = [controls.length > most ? controls.length - most + " more controls" : "", text.length > most ? text.length - most + " more lines" : ""].filter((x) => x !== "");
    const notes = [note, cut.length > 0 ? cut.join(" and ") + " not shown: use find to narrow down" : undefined, s.truncated ? "the window holds more than was read" : undefined].filter((x) => x !== undefined);
    return { window: String(w.hwnd), title: clean(s.title !== "" ? s.title : w.title, 120), controls: controls.slice(0, most), text: text.slice(0, most), ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
  }

  look(target: string, o: LookOptions = {}): Promise<View> {
    return this.on(target, o.signal, async (w) => this.view(w, await this.snap(w), o));
  }

  /** The steps in order, each on a fresh reading of the window; the first that cannot be done ends it. Ends with what the window shows then. */
  act(target: string, steps: Step[], o: LookOptions = {}): Promise<{ done: string[]; stopped?: string; now: View }> {
    return this.on(target, o.signal, async (w, signal) => {
      const done: string[] = [];
      let stopped: string | undefined;
      for (const step of steps.slice(0, 25)) {
        if (signal.aborted) { stopped = "stopped by the user"; break; }
        try {
          done.push(await this.step(w, step));
        } catch (e) {
          stopped = step.do + ("target" in step && step.target !== undefined ? " " + JSON.stringify(step.target) : "") + ": " + (e as Error).message;
          break;
        }
        await pause(step.do === "wait" ? 0 : this.opts.settleMs ?? 250);
      }
      return { done, ...(stopped !== undefined ? { stopped } : {}), now: this.view(w, await this.snap(w), o) };
    });
  }

  private pick(w: DesktopWindow, s: WindowSnapshot, target: string, writable: boolean): UiaNode {
    const named = this.named(w, s);
    if (/^e\d+$/.test(target)) {
      const hit = named.find((x) => x.ref === target);
      if (hit === undefined) throw new DesktopRunError("NOT_FOUND", "that control is no longer there; look again");
      return hit.node;
    }
    const want = target.trim().toLowerCase();
    const usable = named.filter(({ node }) => (writable ? WRITES.has(node.type) : true)).map(({ node }) => node);
    const exact = usable.filter((n) => n.name.trim().toLowerCase() === want);
    const hits = exact.length > 0 ? exact : usable.filter((n) => want !== "" && n.name.toLowerCase().includes(want));
    const shown = hits.filter((n) => !n.offscreen);
    const all = shown.length > 0 ? shown : hits;
    if (all.length === 0) throw new DesktopRunError("NOT_FOUND", "no such control; look again");
    if (all.length > 1) throw new DesktopRunError("AMBIGUOUS", all.length + " controls match; use its e-number from a look");
    return all[0]!;
  }

  private async step(w: DesktopWindow, step: Step): Promise<string> {
    if (step.do === "wait") {
      const s = Math.min(Math.max(step.seconds ?? 1, 0.1), 15);
      await pause(s * 1000);
      return "waited " + s + " s";
    }
    const s = await this.snap(w);
    if (step.do === "scroll") {
      if (this.driver.scroll === undefined) throw new DesktopRunError("UNSUPPORTED", "scrolling is not possible here");
      const node = step.target === undefined ? undefined : this.pick(w, s, step.target, false);
      const moved = await this.driver.scroll(w, s.seq, node?.id, step.direction ?? "down");
      return moved ? "scrolled " + (step.direction ?? "down") : "nothing to scroll " + (step.direction ?? "down");
    }
    const node = this.pick(w, s, step.target, step.do === "type" || step.do === "clear");
    const label = node.type + " " + JSON.stringify(clean(node.name, 60));
    if (!node.enabled) throw new DesktopRunError("REFUSED", label + " is off");
    if (step.do === "type") {
      await this.driver.insert(w, s.seq, node.id, step.text, isCdpWindow(w) ? "auto" : "value");
      // Web pages in particular may act on the text (show a button, filter a list) only once a key arrives.
      if (this.driver.nudge !== undefined && !isCdpWindow(w)) {
        const now = await this.snap(w);
        const box = now.nodes.find((n) => n.type === node.type && n.name === node.name && n.automationId === node.automationId);
        if (box !== undefined) await this.driver.nudge(w, now.seq, box.id).catch(() => false);
      }
      return "typed into " + label;
    }
    if (step.do === "clear") {
      if (!(await this.driver.clear(s.seq, node.id))) throw new DesktopRunError("REFUSED", label + " cannot be cleared");
      return "cleared " + label;
    }
    if (USERS_OWN.test(node.name) || node.automationId === "Close" || (/^close$/i.test(node.name.trim()) && node.depth <= 3)) {
      throw new DesktopRunError("REFUSED", label + " is the user's own decision (sending, buying, deleting, signing in, accepting or closing); ask the user to press it");
    }
    if (step.do === "open") { await this.driver.expand(w, s.seq, node.id, { background: true }); return "opened " + label; }
    if (step.do === "close") {
      if (!((await this.driver.collapse?.(w, s.seq, node.id)) ?? false)) throw new DesktopRunError("REFUSED", label + " is not open");
      return "closed " + label;
    }
    await this.driver.invoke(w, s.seq, node.id, { background: true });
    return "clicked " + label;
  }

  /** Starts an installed program out of sight and waits for its window. */
  async open(name: string, signal?: AbortSignal): Promise<{ window: string; title: string; already: boolean }> {
    this.assertOn();
    const want = name.trim().toLowerCase();
    const list = (await this.opts.programs?.()) ?? [];
    const hits = list.filter((p) => p.name.toLowerCase() === want);
    const found = hits.length > 0 ? hits : list.filter((p) => p.name.toLowerCase().includes(want));
    const files = [...new Set(found.map((p) => p.file.toLowerCase()))];
    if (want === "" || files.length === 0) throw new DesktopRunError("NOT_FOUND", "no installed program is called " + JSON.stringify(name));
    if (files.length > 1) throw new DesktopRunError("AMBIGUOUS", JSON.stringify(name) + " could be: " + found.slice(0, 8).map((p) => p.name).join(", "));
    const { file } = found[0]!;
    const probe: DesktopWindow = { hwnd: 0, pid: 0, title: found[0]!.name, className: "", rect: [0, 0, 0, 0], visible: false, exePath: file, version: "" };
    const why = await this.refusal(probe);
    if (why !== null) throw new DesktopRunError("REFUSED", found[0]!.name + " is not opened: " + why);
    const look = async (): Promise<DesktopWindow | undefined> => ((await this.driver.listAll?.()) ?? []).find((w) => w.exePath.toLowerCase() === file.toLowerCase() && w.title.trim() !== "");
    const there = await look();
    if (there !== undefined) return { window: String(there.hwnd), title: there.title, already: true };
    if (this.opts.start === undefined) throw new DesktopRunError("UNSUPPORTED", "programs cannot be started here");
    const r = await this.opts.start(file);
    if (!r.ok) throw new DesktopRunError("FAILED", r.reason);
    for (const until = Date.now() + 20_000; Date.now() < until && signal?.aborted !== true; await pause(250)) {
      const w = await look();
      if (w !== undefined) return { window: String(w.hwnd), title: w.title, already: false };
    }
    throw new DesktopRunError("NOT_RUNNING", found[0]!.name + " was started but showed no window within 20 s");
  }
}

const pause = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
