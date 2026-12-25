/**
 * AppControl (router/control.ts) for a desktop app, generically through UI Automation: nothing here knows any app.
 * Reading is read-only: the model picker is opened, its options are read and it is closed again; no option is clicked.
 * select() clicks exactly one option whose accessible name equals the requested id, never a locked or disabled one, and
 * reads the app back to verify. Everything an app shows is data; nothing it says is ever acted on beyond that match.
 */
import { newChatControl, perProject } from "./harness-chat.js";
import crypto from "node:crypto";
import { effortRank, type AppCapabilities, type AppControl, type AppModel, type AppSession, type SelectResult } from "../control.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type UiaNode, type WindowSnapshot } from "./driver.js";
import { DesktopRunError, readyWindow } from "./calibrate.js";
import type { DesktopManager } from "./desktop-agent.js";
import { contentLines, findInput, matchInput, norm } from "./heuristics.js";
import { pressUnseen } from "./own-project.js";
import type { ControlHint } from "./profiles.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function driven<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof DesktopDriverError) throw new DesktopRunError(e.code, e.message);
    throw e;
  }
}

/** A key for the app's window. Another window is in front: the app's comes forward unseen for that moment, and the user's is back at once. */
async function pressKey(driver: DesktopDriver, win: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void> {
  try {
    await driver.press(win, keys, focus);
  } catch (e) {
    if (!(e instanceof DesktopDriverError) || e.code !== "GUARD" || driver.holdUnseen === undefined) throw e;
    await pressUnseen(driver, win, keys, focus);
  }
}

const key = (n: UiaNode) => n.type + "|" + n.name + "|" + n.automationId;
const visible = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];
/** The picker itself shows again under a new name when it is open ("Select effort"): it is not one of its options. */
const sameBox = (a: UiaNode, b: UiaNode) => a.rect.every((v, i) => Math.abs(v - b.rect[i]!) <= 2);
const inside = (inner: UiaNode, outer: UiaNode, slack = 2) => inner.rect[0] >= outer.rect[0] - slack && inner.rect[2] <= outer.rect[2] + slack && inner.rect[1] >= outer.rect[1] - slack && inner.rect[3] <= outer.rect[3] + slack;

/** Buttons that are calls to action, not models: never listed and never clicked. */
const CTA = /^(upgrade|subscribe|get (plus|pro|max)|sign|log ?in|log ?out|buy|purchase|delete)/i;

const OPTION_TYPES = new Set(["MenuItem", "ListItem", "RadioButton", "Button", "CheckBox", "Hyperlink"]);
const NOT_PICKER = /search|sidebar|account|profile|setting|share|history|attach|upload|voice|send|stop|regenerat|copy|close|minimi|maximi|help|sign|log ?in|upgrade|new chat/i;
const LOCK_BADGE = /^(pro|plus|max|team|enterprise|upgrade|locked|premium|paid)$/i;
const LOCK_TEXT = /upgrade|locked|subscri|\b(pro|plus|max|team|enterprise|premium) (plan|subscription|only|users)\b|requires? (a )?(paid|pro|plus|max)|not available|unavailable|coming soon/i;
/** A label that reads like a model name or its effort: an id with a slash or digits, an effort word, or a common model word. */
const LOOKS_LIKE_MODEL = /\/|\b[a-z]+-?\d|\d\.\d|\b(auto|fast|mini|nano|pro|flash|turbo|sonnet|opus|haiku|gpt|claude|gemini|llama|qwen|grok|deepseek|mistral|free|low|medium|high|max|extra|minimal|thinking|reasoning)\b/i;
const EFFORT_CONTROL = /effort|thinking|reasoning|think longer|think harder|model variant/i;

/** How often, and how many times, an opened popup is looked at until its options are there. */
const POPUP_LOOK_MS = 200;
const POPUP_LOOKS = 14;

/** A row can hold a button of its own ("Add to favorites"): that is not an option, it only acts on the row. */
export function withoutRowButtons(items: UiaNode[]): UiaNode[] {
  return items.filter((n) => !items.some((row) => row !== n && !sameBox(row, n) && inside(n, row) && norm(n.name) !== norm(row.name) && norm(row.name).endsWith(norm(n.name))));
}

interface Open {
  /** The popup's own controls (new since the picker was opened), in order. */
  items: UiaNode[];
  snap: WindowSnapshot;
  picker: UiaNode;
}

/** Dropdowns beside a message box that are never the model list ("More actions", "Default Permission", "Add files"). */
const OTHER_MENU = /\b(more (actions|options)|actions?|add|attach|upload|permissions?|approval|branch|folder|project|workspace|language|history|share|export|account|profile|voice|dictate)\b/i;

/** The picker control in a snapshot: the stored hint, else a control whose name mentions "model", else a combo box or dropdown button near the input or the window top. */
export function findPicker(nodes: UiaNode[], hint: ControlHint | undefined, win: DesktopWindow, kind: "model" | "effort"): UiaNode | null {
  const byHint = hint !== undefined ? nodes.find((n) => visible(n) && n.type === hint.type && ((hint.automationId !== "" && n.automationId === hint.automationId) || (hint.automationId === "" && n.name === hint.name))) : undefined;
  if (byHint !== undefined) return byHint;
  const input = findInput(nodes)?.node ?? null;
  // A plain link is not a dropdown: a chat in the history list whose title reads like a model ("Try the max plan") must not be opened.
  const triggers = nodes.filter((n) => visible(n) && n.enabled && ["ComboBox", "Button", "MenuItem", "SplitButton", "Hyperlink"].includes(n.type) && (n.type !== "Hyperlink" || n.expanded !== undefined || /model/i.test(n.name + " " + n.automationId)) && n.name.trim() !== "" && n.name.length <= 80 && !NOT_PICKER.test(n.name));
  const scored = triggers.map((n) => {
    let score = 0;
    const text = n.name + " " + n.automationId;
    if (kind === "model") {
      if (/model/i.test(text)) score += 100;
      else if (LOOKS_LIKE_MODEL.test(n.name)) score += 50;
      if (EFFORT_CONTROL.test(n.name) && !/model/i.test(text)) score -= 200;
      // "Choose model variant" sets how the chosen model works; the model itself is another control.
      if (/\bvariants?\b/i.test(text)) score -= 200;
      if (OTHER_MENU.test(n.name) && !/model/i.test(text) && !LOOKS_LIKE_MODEL.test(n.name)) score -= 200;
    } else {
      if (EFFORT_CONTROL.test(text)) score += 100;
      else return { n, score: -1 };
    }
    if (n.type === "ComboBox") score += 60;
    if (n.expanded !== undefined) score += 30;
    const nearTop = n.rect[1] - win.rect[1] < 140;
    const nearInput = input !== null && Math.abs(n.rect[1] - input.rect[1]) < 160;
    if (nearTop) score += 10;
    if (nearInput) score += 10;
    return { n, score };
  });
  const best = scored.filter((x) => x.score >= (kind === "model" ? 60 : 100)).sort((a, b) => b.score - a.score)[0];
  return best?.n ?? null;
}

const hintOf = (n: UiaNode): ControlHint => ({ type: n.type, name: n.name, automationId: n.automationId });

/** Reads one option row into a model: name verbatim, its description, whether it is usable and which is selected. */
function modelOf(item: UiaNode, rowText: UiaNode[], buttons: UiaNode[] = []): AppModel & { descr: string } {
  const own = rowText.filter((t) => inside(t, item) && norm(t.name) !== norm(item.name) && t.name.trim() !== "");
  const descr = own.map((t) => norm(t.name)).join(" · ");
  const badge = own.find((t) => LOCK_BADGE.test(norm(t.name)));
  const lockText = own.find((t) => LOCK_TEXT.test(t.name)) ?? (LOCK_TEXT.test(item.name) ? item : undefined);
  let lockedReason: string | undefined;
  if (badge !== undefined) lockedReason = norm(badge.name);
  else if (lockText !== undefined) lockedReason = norm(lockText.name);
  else if (!item.enabled) lockedReason = "shown disabled by the app";
  const usable = lockedReason === undefined && item.enabled;
  const selected = item.selected === true || item.toggled === true || own.some((t) => /^(selected|current|checked|✓|✔)$/i.test(norm(t.name)));
  // A row's name repeats the words of the buttons in it ("GPT-5 Add to favorites").
  const label = buttons.reduce((name, b) => (inside(b, item) && !sameBox(b, item) && norm(b.name) !== "" && name.length > norm(b.name).length && name.endsWith(norm(b.name)) ? name.slice(0, -norm(b.name).length).trim() : name), norm(item.name));
  return { id: item.name, label: label === norm(item.name) ? item.name : label, usable, ...(lockedReason !== undefined ? { lockedReason } : {}), ...(selected ? { selected: true } : {}), descr };
}

/**
 * The model to switch to when the app says it cannot use the chosen one: only one that costs nothing as far as the app shows. A model
 * marked free first, then the app's own automatic choice; where the list shows prices or plans and none is free, nothing is chosen.
 */
export function replacementModel(models: Array<AppModel & { descr?: string }>, refused: ReadonlySet<string>): string | null {
  const text = (m: AppModel & { descr?: string }) => m.label + " " + (m.descr ?? "");
  const open = models.filter((m) => m.usable && !refused.has(m.id) && m.selected !== true && !/\b(paid|pro|plus|premium|upgrade|credits?|api key|byok)\b|[$€₹£]/i.test(text(m)));
  // The very large ones keep a prompt waiting: the others first.
  const slow = (m: AppModel) => Number(/\b(ultra|max|xhigh|thinking|reasoning|\d{3}b)\b/i.test(m.label));
  const free = open.filter((m) => /\bfree\b/i.test(text(m))).sort((a, b) => slow(a) - slow(b));
  return (free[0] ?? open.find((m) => /^(auto|automatic|default)\b/i.test(norm(m.label))))?.id ?? null;
}

export type DesktopControl = AppControl & { modelsIn(win: DesktopWindow, signal: AbortSignal): Promise<Array<AppModel & { descr: string }>>; selectIn(win: DesktopWindow, signal: AbortSignal, opts: SelectIn): Promise<SelectResult> };
/** `known`: the list as it was just read, so it is not opened again only to be read. */
export interface SelectIn { model?: string; effort?: string; known?: Array<AppModel & { descr: string }> }

export function makeControl(manager: DesktopManager, appId: string): DesktopControl {
  const info = () => manager.app(appId);

  /** Opens a dropdown and reads what appeared; the caller must close it. */
  async function openPicker(driver: DesktopDriver, win: DesktopWindow, picker: UiaNode, before: WindowSnapshot): Promise<Open> {
    const beforeKeys = new Set(before.nodes.filter(visible).map(key));
    await driven(driver.expand(win, before.seq, picker.id, { background: true }));
    const optionsOf = (s: WindowSnapshot) => withoutRowButtons(s.nodes.filter((n) => visible(n) && OPTION_TYPES.has(n.type) && n.name.trim() !== "" && !beforeKeys.has(key(n)) && !sameBox(n, picker) && !CTA.test(n.name.trim())));
    // Read as soon as the options are there and no more are being added; a busy computer can need seconds to draw them.
    let after = before;
    let items: UiaNode[] = [];
    for (let i = 0, count = -1; i < POPUP_LOOKS; i++) {
      await sleep(POPUP_LOOK_MS);
      after = await driven(driver.snapshot(win));
      items = optionsOf(after);
      if (items.length > 0 && items.length === count) break;
      count = items.length;
    }
    // A popup that is its own window (some toolkits): read it too.
    if (items.length === 0) {
      const others = (await driven(driver.listWindows({ pids: [win.pid] }))).filter((w) => w.hwnd !== win.hwnd && w.visible);
      for (const w of others) {
        const s = await driven(driver.snapshot(w));
        items.push(...s.nodes.filter((n) => visible(n) && OPTION_TYPES.has(n.type) && n.name.trim() !== ""));
      }
      // Only the last window read can be acted on: the app's own again.
      if (others.length > 0) after = await driven(driver.snapshot(win));
    }
    return { items, snap: after, picker };
  }

  /**
   * Opens the picker and, for a menu whose entries are submenus ("Select model", "Power"), opens each of those too, only by
   * expanding them: nothing is chosen. Entries that are plain actions ("Reset to default") are listed but never touched.
   */
  async function openMenu(driver: DesktopDriver, win: DesktopWindow, picker: UiaNode, before: WindowSnapshot): Promise<Open & { subs: Array<{ trigger: UiaNode; items: UiaNode[] }> }> {
    const o = await openPicker(driver, win, picker, before);
    const triggers = o.items.filter((i) => i.type === "MenuItem" && i.expanded !== undefined && i.enabled).slice(0, 5);
    if (triggers.length === 0) return { ...o, subs: [] };
    const seen = new Set(o.snap.nodes.filter(visible).map(key));
    let snap = o.snap;
    const subs: Array<{ trigger: UiaNode; items: UiaNode[] }> = [];
    const all = [...o.items];
    for (const t of triggers) {
      const cur = snap.nodes.find((n) => visible(n) && key(n) === key(t));
      if (cur === undefined) continue;
      // A submenu that cannot be opened is skipped; the popup is left to the caller's close.
      try {
        await driven(driver.expand(win, snap.seq, cur.id, { background: true }));
      } catch (e) {
        if (e instanceof DesktopRunError && (e.code === "GUARD" || e.code === "STOPPED")) throw e;
        continue;
      }
      await sleep(600);
      snap = await driven(driver.snapshot(win));
      const items = snap.nodes.filter((n) => visible(n) && OPTION_TYPES.has(n.type) && n.name.trim() !== "" && !seen.has(key(n)) && !sameBox(n, picker) && !CTA.test(n.name.trim()));
      for (const i of items) seen.add(key(i));
      subs.push({ trigger: t, items });
      all.push(...items);
    }
    return { items: all, snap, picker, subs };
  }

  /** Closes the popup with Escape and checks that it is gone. */
  async function closePicker(driver: DesktopDriver, win: DesktopWindow, opened: Open): Promise<void> {
    const gone = (s: WindowSnapshot) => {
      const now = new Set(s.nodes.filter(visible).map(key));
      return opened.items.length === 0 || opened.items.every((i) => !now.has(key(i)));
    };
    let snap = opened.snap;
    for (let i = 0; i < 3; i++) {
      // Escape goes to the focused control: the picker is focused first so the page, not another control, gets it.
      const pickerNow = snap.nodes.find((n) => visible(n) && key(n) === key(opened.picker));
      if (i === 0 && pickerNow !== undefined && (await driver.collapse?.(win, snap.seq, pickerNow.id).catch(() => false)) === true) {
        await sleep(250);
        snap = await driven(driver.snapshot(win));
        if (gone(snap)) return;
        continue;
      }
      await driven(pressKey(driver, win, "ESCAPE", pickerNow !== undefined ? { snapshot: snap.seq, id: pickerNow.id } : undefined));
      await sleep(500);
      snap = await driven(driver.snapshot(win));
      if (gone(snap)) return;
    }
    throw new DesktopRunError("POPUP_OPEN", "the picker's popup did not close after Escape; nothing was selected");
  }

  async function snapshotReady(driver: DesktopDriver, win: DesktopWindow, signal: AbortSignal): Promise<WindowSnapshot> {
    return readyWindow(driver, win, signal);
  }

  /** Reads the model picker (and the effort control): opens, reads, closes. Returns null for no picker. */
  async function readPicker(driver: DesktopDriver, win: DesktopWindow, signal: AbortSignal): Promise<{ models: Array<AppModel & { descr: string }>; effort: string[]; effortCurrent: string | null; pickerHint: ControlHint; effortHint?: ControlHint } | null> {
    const profile = manager.profile(appId);
    let snap = await snapshotReady(driver, win, signal);
    const picker = findPicker(snap.nodes, profile?.modelPicker, win, "model");
    if (picker === null) return null;
    let opened: Open | null = null;
    try {
      const menu = await openMenu(driver, win, picker, snap).catch(async (e: unknown) => {
        // Whatever stopped the reading, a popup that was opened is closed again.
        await closePicker(driver, win, { items: [], snap, picker }).catch(() => undefined);
        throw e;
      });
      opened = menu;
      // Lock hints are often visually hidden text (screen-reader only): text inside a row counts whether or not it is on screen.
      const rowText = opened.snap.nodes.filter((n) => n.type === "Text" && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1]);
      const options = menu.subs.length === 0 ? menu.items : menu.subs.flatMap((s) => s.items);
      // Effort words inside the picker are its effort levels, not models. With submenus ("Select model", "Power"), the models are
      // the submenu named for models, and the rest of the top level (actions such as "Reset to default") is neither.
      const effortItems = options.filter((o) => effortRank(norm(o.name)) !== null);
      const effortSubs = new Set(menu.subs.filter((s) => EFFORT_CONTROL.test(s.trigger.name) || /power|speed|intensity/i.test(s.trigger.name)).flatMap((s) => s.items));
      const modelSubs = menu.subs.filter((s) => /model/i.test(s.trigger.name));
      // "More models" / "Legacy models" hold the rest of the list: the models shown at the top level belong to it too.
      const overflow = modelSubs.length > 0 && modelSubs.every((s) => /\b(more|other|older|legacy|additional|all)\b/i.test(s.trigger.name));
      const top = overflow ? menu.items.filter((i) => !menu.subs.some((s) => s.trigger === i || s.items.includes(i)) && i.type !== "Hyperlink" && LOOKS_LIKE_MODEL.test(i.name)) : [];
      const pool = menu.subs.length === 0 ? options : modelSubs.length > 0 ? [...top, ...modelSubs.flatMap((s) => s.items)] : options.filter((o) => !effortSubs.has(o));
      for (const o of effortSubs) if (!effortItems.includes(o)) effortItems.push(o);
      const modelItems = pool.filter((o) => !effortItems.includes(o) && !EFFORT_CONTROL.test(o.name));
      const buttons = opened.snap.nodes.filter((n) => n.type === "Button" && visible(n));
      // The same model can stand in the list twice ("Recent", and under its provider).
      const models = [...new Map(modelItems.map((i) => modelOf(i, rowText, buttons)).sort((a, b) => Number(a.selected === true) - Number(b.selected === true)).map((x) => [x.id, x])).values()];
      models.sort((a, b) => modelItems.findIndex((i) => i.name === a.id) - modelItems.findIndex((i) => i.name === b.id));
      if (models.length === 0) {
        await closePicker(driver, win, opened);
        opened = null;
        return null;
      }
      const effortFromPicker = effortItems.map((o) => o.name);
      const effortCurrentPicker = effortItems.find((o) => o.selected === true || o.toggled === true)?.name ?? null;
      await closePicker(driver, win, opened);
      opened = null;
      // The effort control outside the picker: a toggle (Extended thinking) or a selector.
      snap = await driven(driver.snapshot(win));
      let effort = effortFromPicker;
      let effortCurrent = effortCurrentPicker;
      let effortHint: ControlHint | undefined;
      if (effort.length === 0) {
        const ctl = findPicker(snap.nodes, profile?.effortControl, win, "effort");
        if (ctl !== null) {
          effortHint = hintOf(ctl);
          if (ctl.toggled !== undefined) {
            effort = ["off", "on"];
            effortCurrent = ctl.toggled ? "on" : "off";
          } else {
            const eo = await openPicker(driver, win, ctl, snap);
            try {
              const levels = eo.items.filter((o) => effortRank(norm(o.name)) !== null);
              effort = levels.map((o) => o.name);
              effortCurrent = levels.find((o) => o.selected === true || o.toggled === true)?.name ?? null;
            } finally {
              await closePicker(driver, win, eo);
            }
          }
        }
      }
      return { models, effort, effortCurrent, pickerHint: hintOf(picker), ...(effortHint !== undefined ? { effortHint } : {}) };
    } finally {
      // Whatever happened, the popup is closed before the lock is let go.
      if (opened !== null) await closePicker(driver, win, opened).catch(() => undefined);
    }
  }

  const strip = ({ descr: _d, ...m }: AppModel & { descr: string }): AppModel => m;

  return {
    appId,

    async capabilities(): Promise<AppCapabilities> {
      const data = info()?.desktop.capabilities;
      const base: AppCapabilities = { files: false, terminal: false, web: false, images: false, structuredTools: false, maxInputChars: manager.profile(appId)?.maxInputChars ?? null, persistentChat: true, source: "assumed" };
      if (data === undefined) return base;
      return { ...base, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)), source: "registry" } as AppCapabilities;
    },

    async newSession(opts): Promise<AppSession> {
      const title = opts.title.replace(/\s+/g, " ").trim().slice(0, 120);
      await manager.withWindow(appId, opts.signal, async (win, signal) => {
        const driver = manager.driver;
        const profile = manager.profile(appId);
        const registryShortcut = info()?.desktop.newChatShortcut ?? null;
        const shortcut = profile?.newChatShortcut ?? registryShortcut;
        let snap = await snapshotReady(driver, win, signal);
        const convo = (s: WindowSnapshot): string[] => {
          const input = (profile !== null ? matchInput(profile.input, s.nodes) : null) ?? findInput(s.nodes)?.node ?? null;
          if (input === null) return contentLines(s.nodes);
          return s.nodes.filter((n) => n.type === "Text" && n.name.trim() !== "" && n.rect[3] <= input.rect[1] && n.rect[0] >= input.rect[0] - 24 && n.rect[2] <= input.rect[2] + 24).map((n) => norm(n.name));
        };
        const earlier = convo(snap);
        const hint = profile?.newChatButton;
        const control = newChatControl(snap.nodes, { hint, folder: manager.ownFolder(appId) ?? undefined });
        if (control === undefined && perProject(snap.nodes)) throw new DesktopRunError("NO_NEW_CHAT", "the app starts chats inside projects and offers none for the harness's own folder: nothing was sent");
        if (control !== undefined) {
          await driven(driver.invoke(win, snap.seq, control.id, { background: true }));
          manager.updateProfile(appId, { newChatButton: hintOf(control) });
        } else if (shortcut !== null && shortcut !== "") {
          await driven(pressKey(driver, win, shortcut));
        } else if (earlier.length > 0) {
          throw new DesktopRunError("NO_NEW_CHAT", "no new-chat control found and no shortcut is known for this app, and the open chat is not empty: a fresh chat cannot be confirmed, so nothing was sent");
        }
        await sleep(1200);
        snap = await driven(driver.snapshot(win));
        const now = convo(snap);
        // Headers and a greeting stay on screen; what matters is that the conversation changed: some earlier line is gone.
        const removed = earlier.filter((l) => !now.includes(l));
        if (earlier.length > 2 && removed.length === 0) throw new DesktopRunError("NOT_FRESH", "the chat still shows the same earlier messages after starting a new one: a fresh chat cannot be confirmed, so nothing was sent");
      });
      manager.setNextTitle(appId, title);
      return { sessionId: crypto.randomUUID(), title, titledByApp: false, fresh: true };
    },

    async listModels(opts): Promise<AppModel[] | null> {
      return manager.withWindow(appId, opts?.signal, async (win, signal) => {
        const read = await readPicker(manager.driver, win, signal);
        if (read === null) {
          manager.setModels(appId, null);
          return null;
        }
        manager.updateProfile(appId, { modelPicker: read.pickerHint, ...(read.effortHint !== undefined ? { effortControl: read.effortHint } : {}) });
        const out = read.models.map((m) => {
          const clean = strip(m);
          return m.selected === true && read.effort.length > 0 ? { ...clean, effortLevels: read.effort } : clean;
        });
        manager.setModels(appId, out);
        return out;
      });
    },

    async select(opts): Promise<SelectResult> {
      return manager.withWindow(appId, opts.signal, (win, signal) => selectIn(win, signal, opts));
    },

    selectIn,
    modelsIn: async (win, signal) => (await readPicker(manager.driver, win, signal))?.models ?? [],
  };

  /** select() on a window the caller already holds (a routed prompt picks its model under its own lock). */
  async function selectIn(win: DesktopWindow, signal: AbortSignal, opts: SelectIn): Promise<SelectResult> {
        const driver = manager.driver;
        const profile = manager.profile(appId);
        const before = opts.known !== undefined ? { models: opts.known, effort: [], effortCurrent: null, pickerHint: undefined } : await readPicker(driver, win, signal);
        if (before === null) return { ok: false, selected: null, effort: null, note: "this app has no model picker" };
        const previous = before.models.find((m) => m.selected === true)?.id ?? null;
        let note = "";
        if (opts.model !== undefined) {
          const want = before.models.find((m) => m.id === opts.model);
          if (want === undefined) return { ok: false, selected: previous, effort: before.effortCurrent, note: "no model named exactly " + JSON.stringify(opts.model) + " in the app's list" };
          if (!want.usable) return { ok: false, selected: previous, effort: before.effortCurrent, note: want.id + " is not available on this account" + (want.lockedReason !== undefined ? " (" + want.lockedReason + ")" : "") };
          if (want.selected !== true) {
            const choose = async (id: string): Promise<void> => {
              const snap = await snapshotReady(driver, win, signal);
              const picker = findPicker(snap.nodes, profile?.modelPicker ?? before.pickerHint, win, "model");
              if (picker === null) throw new DesktopRunError("NO_PICKER", "the model picker is gone");
              const opened = await openPicker(driver, win, picker, snap);
              let at = opened.snap;
              let item = opened.items.find((i) => i.name === id);
              // Not at the top: the submenus ("More models") are opened one by one until it shows.
              for (const t of item === undefined ? opened.items.filter((i) => i.type === "MenuItem" && i.expanded !== undefined && i.enabled).slice(0, 5) : []) {
                const cur = at.nodes.find((n) => visible(n) && key(n) === key(t));
                if (cur === undefined) continue;
                await driven(driver.expand(win, at.seq, cur.id, { background: true })).catch(() => undefined);
                await sleep(600);
                at = await driven(driver.snapshot(win));
                item = at.nodes.find((n) => visible(n) && OPTION_TYPES.has(n.type) && n.name === id && !sameBox(n, picker));
                if (item !== undefined) break;
              }
              if (item === undefined || !item.enabled) {
                await closePicker(driver, win, opened);
                throw new DesktopRunError("NO_OPTION", "the option " + JSON.stringify(id) + " is not in the open picker");
              }
              await driven(driver.invoke(win, at.seq, item.id, { background: true }));
              await sleep(500);
              // A picker that stays open is closed; one that closed itself needs nothing.
              let s = await driven(driver.snapshot(win));
              const isOpen = () => opened.items.some((i) => s.nodes.some((n) => visible(n) && key(n) === key(i)));
              // A row that was only marked is chosen by Enter: in a list with a search box after searching for it, and only while it is
              // the first match (Enter takes that one); in a list without one with the key on the row itself.
              if (isOpen() && item.type === "ListItem") {
                const search = s.nodes.find((n) => visible(n) && n.type === "Edit" && n.enabled && /search|filter|find/i.test(n.name) && !snap.nodes.some((o) => visible(o) && key(o) === key(n)));
                if (search !== undefined) {
                  const words = norm(before!.models.find((m) => m.id === id)?.label ?? id).replace(/(\s+\(?(free|none|minimal|low|medium|high|x?high|max)\)?)+$/i, "");
                  await driven(driver.insert(win, s.seq, search.id, words, "value"));
                  await sleep(400);
                  s = await driven(driver.snapshot(win));
                  const box = s.nodes.find((n) => key(n) === key(search));
                  const rows = s.nodes.filter((n) => visible(n) && n.type === "ListItem" && n.name.trim() !== "").sort((a, b) => a.rect[1] - b.rect[1]);
                  if (rows[0]?.name === id) await driven(pressKey(driver, win, "ENTER", box !== undefined ? { snapshot: s.seq, id: box.id } : undefined));
                } else {
                  const row = s.nodes.find((n) => visible(n) && n.type === "ListItem" && n.name === id);
                  if (row !== undefined) await driven(pressKey(driver, win, "ENTER", { snapshot: s.seq, id: row.id })).catch(() => undefined);
                }
                await sleep(500);
                s = await driven(driver.snapshot(win));
              }
              const stillOpen = isOpen();
              if (stillOpen) await closePicker(driver, win, { ...opened, snap: s });
            };
            await choose(want.id);
            // An app that marks no row as chosen still shows the choice on the control itself.
            const shown = findPicker((await driven(driver.snapshot(win))).nodes, undefined, win, "model");
            if (opts.effort === undefined && shown !== null && norm(shown.name).toLowerCase().includes(norm(want.label).toLowerCase())) return { ok: true, selected: want.id, effort: null };
            const after = await readPicker(driver, win, signal);
            const now = after?.models.find((m) => m.selected === true)?.id ?? null;
            if (now !== want.id) {
              note = "selecting " + want.id + " could not be verified (the app shows " + (now ?? "nothing") + " as selected)";
              if (previous !== null && now !== previous) await choose(previous).catch(() => undefined);
              return { ok: false, selected: now, effort: after?.effortCurrent ?? null, note };
            }
          }
        }
        if (opts.effort !== undefined) {
          const cur = await readPicker(driver, win, signal);
          const levels = cur?.effort ?? [];
          if (!levels.includes(opts.effort)) return { ok: false, selected: cur?.models.find((m) => m.selected === true)?.id ?? null, effort: cur?.effortCurrent ?? null, note: "no effort level named exactly " + JSON.stringify(opts.effort) + " (the app offers " + (levels.length > 0 ? levels.join(", ") : "none") + ")" };
          if (cur?.effortCurrent !== opts.effort) {
            const snap = await snapshotReady(driver, win, signal);
            const ctl = findPicker(snap.nodes, manager.profile(appId)?.effortControl ?? cur?.effortHint, win, "effort");
            if (ctl !== null && ctl.toggled !== undefined) {
              await driven(driver.invoke(win, snap.seq, ctl.id, { background: true }));
            } else if (ctl !== null) {
              const opened = await openPicker(driver, win, ctl, snap);
              const item = opened.items.find((i) => i.name === opts.effort);
              if (item === undefined || !item.enabled) {
                await closePicker(driver, win, opened);
                return { ok: false, selected: cur?.models.find((m) => m.selected === true)?.id ?? null, effort: cur?.effortCurrent ?? null, note: "the effort option is not selectable" };
              }
              await driven(driver.invoke(win, opened.snap.seq, item.id, { background: true }));
              await sleep(600);
              const s = await driven(driver.snapshot(win));
              if (opened.items.some((i) => s.nodes.some((n) => visible(n) && key(n) === key(i)))) await closePicker(driver, win, opened);
            } else {
              return { ok: false, selected: cur?.models.find((m) => m.selected === true)?.id ?? null, effort: cur?.effortCurrent ?? null, note: "the effort control was not found" };
            }
            await sleep(500);
            const after = await readPicker(driver, win, signal);
            if (after?.effortCurrent !== opts.effort) return { ok: false, selected: after?.models.find((m) => m.selected === true)?.id ?? null, effort: after?.effortCurrent ?? null, note: "setting the effort could not be verified" };
          }
        }
        const final = await readPicker(driver, win, signal);
        return { ok: true, selected: final?.models.find((m) => m.selected === true)?.id ?? null, effort: final?.effortCurrent ?? null, ...(note !== "" ? { note } : {}) };
  }
}
