/**
 * Apps that work inside a project show which one by their message box. A prompt must never land in one of the user's projects (or in a
 * whole drive), so such an app is moved to the harness's own folder first, and when that cannot be done nothing is sent.
 * Generic: nothing here names an app. An app that shows no project there is left as it is.
 */
import type { DesktopDriver, DesktopWindow, UiaNode, WindowSnapshot } from "./driver.js";
import { findInput, norm } from "./heuristics.js";

/** How far from the message box, in pixels, the project an app works in is shown. */
const NEAR_PX = 160;
/** Every drive path in a text, so the part that is not one can be measured (a segment stops at whitespace: prose is not a path). */
const DRIVE_PATHS = /[a-z]:[\\/](?:[^\s\\/:*?"<>|,]+\\)*[^\s\\/:*?"<>|,]*/gi;
/** Text around the path a label may still carry ("Project: ", "Working in "); a sentence that mentions one is longer. */
const AROUND_PATH = 24;
const CLICKABLE = new Set(["Button", "SplitButton", "ComboBox", "MenuItem", "ListItem", "Hyperlink", "TabItem"]);
const ADD_PROJECT = /^(add|open|new|choose|select|pick|browse( for)?)( a| an| the)?( existing| local)? (project|folder|directory|workspace)\b/i;
const FOLDER_BOX = /folder|directory|path|project|search/i;
/** The button beside a project's name that opens the list of projects, where the name itself is only text. */
const SWITCH_PROJECT = /^(choose|switch|change|select)( a| the| your)? (project|folder|directory|workspace)\b/i;
/** A switch that says its project by name, not by path ("Select project, current: Shop"). */
const NAMED_PROJECT = /^(?:select|choose|switch|change|current)\b.{0,20}?\b(?:project|folder|directory|workspace|repository)\b.{0,20}?\b(?:current|selected|now)\s*[:\uff1a]\s*(.+)$/i;
/** The choice of no project at all: outside every folder of the user's. */
const NO_PROJECT = /^(?:no|without(?: a| any)?) (?:project|folder|directory|workspace|repository)\b|^none$/i;
/** The name on such a switch, or null. */
export const namedProject = (name: string): string | null => NAMED_PROJECT.exec(norm(name))?.[1]?.trim() ?? null;
/** A path longer than this is prose that mentions one, not the label of a project. */
const MAX_LABEL = 200;

export interface OwnProjectResult {
  /** none: the app shows no project; own: already the wanted one; switched: moved to it; refused: another one is shown and stays. */
  state: "none" | "own" | "switched" | "refused";
  /** What the app showed when it could not be moved. */
  shown?: string;
}

const flat = (text: string) => norm(text).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
const baseName = (folder: string) => flat(folder).split("\\").pop() ?? flat(folder);
const namesFolder = (text: string, folder: string): boolean => flat(text).includes(flat(folder)) || flat(text).includes(baseName(folder));
const drawn = (n: UiaNode) => !n.offscreen && n.rect[2] > n.rect[0] && n.rect[3] > n.rect[1];

/**
 * A project label is the path plus a word or two ("Project: C:\work"). A message that mentions a folder ("I saved it to
 * C:\work\a.ts and ran the tests") is not one: taking it for the app's project would refuse a run for no reason.
 */
export function mostlyAPath(text: string): boolean {
  const name = norm(text).trim();
  if (name.length > MAX_LABEL) return false;
  let rest = name.replace(DRIVE_PATHS, "");
  const sawPath = rest !== name;
  // A bare drive ("C:", "M thing C:") is a project label too.
  const bare = /(^|[\s"'(])[a-z]:(?=$|[\s"'().,;])/i.exec(rest);
  if (bare !== null) rest = rest.replace(bare[0], bare[1] ?? "");
  return (sawPath || bare !== null) && rest.length <= AROUND_PATH;
}

/** The labels by the message box that show a folder. */
export function projectLabels(nodes: UiaNode[]): UiaNode[] {
  const input = findInput(nodes)?.node;
  if (input === undefined) return [];
  return nodes.filter((n) => n.id !== input.id && n.type !== "Edit" && n.type !== "Document" && n.code !== true && drawn(n) && (mostlyAPath(n.name) || (CLICKABLE.has(n.type) && namedProject(n.name) !== null))
    && n.rect[1] <= input.rect[3] + NEAR_PX && n.rect[3] >= input.rect[1] - NEAR_PX);
}

/** Whether the screen shows the wanted folder, another one, or none. */
export function shownProject(nodes: UiaNode[], folder: string): { state: "none" | "own" | "other"; labels: UiaNode[] } {
  const labels = projectLabels(nodes);
  const own = (n: UiaNode): boolean => {
    const name = namedProject(n.name);
    return name === null || mostlyAPath(n.name) ? namesFolder(n.name, folder) : NO_PROJECT.test(name) || flat(name) === baseName(folder);
  };
  const other = labels.filter((n) => !own(n));
  if (other.length > 0) return { state: "other", labels: other };
  return { state: labels.length > 0 ? "own" : "none", labels };
}

export interface OwnProjectOptions {
  /** The driver that sees native windows (a folder dialog); default the same driver. */
  native?: DesktopDriver;
  settleMs?: number;
  /** How long a folder box is waited for after "add project". */
  dialogMs?: number;
  signal?: AbortSignal;
  onStep?: (line: string) => void;
}

/** Presses a key in a window that is kept out of sight: in front for that moment, unseen, and the user's window back at once. */
export async function pressUnseen(driver: DesktopDriver, win: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void> {
  if (driver.holdUnseen === undefined || driver.letBack === undefined) return void (await driver.press(win, keys, focus).catch(() => undefined));
  const user = await driver.foregroundInfo().catch(() => null);
  if (!(await driver.holdUnseen(win).then((r) => r.ok, () => false))) return;
  try {
    if ((await driver.foreground(win)).ok) await driver.press(win, keys, focus);
  } catch { /* the view is looked at again anyway */ } finally {
    await driver.letBack(win, user?.hwnd).catch(() => undefined);
  }
}

/** Moves the app to `folder` when it shows another one. */
export async function ensureOwnProject(driver: DesktopDriver, win: DesktopWindow, folder: string, opts: OwnProjectOptions = {}): Promise<OwnProjectResult> {
  const settleMs = opts.settleMs ?? 1500;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const look = (nodes: UiaNode[]): string => nodes.map((n) => n.type + ":" + norm(n.name)).join("|");
  const pause = () => wait(settleMs);
  let snap: WindowSnapshot = await driver.snapshot(win);
  const first = shownProject(snap.nodes, folder);
  if (first.state !== "other") return { state: first.state };
  const shown = norm(first.labels[0]!.name).slice(0, 80);
  const refused: OwnProjectResult = { state: "refused", shown };
  // The switcher is the control that shows the project.
  const box = findInput(snap.nodes)?.node;
  const switcher = first.labels.find((n) => CLICKABLE.has(n.type) && n.enabled)
    ?? snap.nodes.find((n) => box !== undefined && CLICKABLE.has(n.type) && n.enabled && drawn(n) && SWITCH_PROJECT.test(norm(n.name)) && n.rect[1] <= box.rect[3] + NEAR_PX && n.rect[3] >= box.rect[1] - NEAR_PX);
  if (switcher === undefined) return refused;
  const press = async (node: UiaNode) => {
    const before = look(snap.nodes);
    await driver.invoke(win, snap.seq, node.id, { background: true });
    if (settleMs < 400) await pause();
    // Gone on with as soon as the view has changed and stands still.
    for (let last = before, until = Date.now() + settleMs; settleMs >= 400 && Date.now() < until; ) {
      await wait(150);
      const now = look((await driver.snapshot(win)).nodes);
      if (now !== before && now === last) break;
      last = now;
    }
    snap = await driver.snapshot(win);
  };
  const entry = () => snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && drawn(n) && namesFolder(n.name, folder) && !/delete|remove|close/i.test(n.name));
  const moved = async (): Promise<OwnProjectResult | null> => {
    snap = await driver.snapshot(win);
    if (shownProject(snap.nodes, folder).state === "other") return null;
    // The old project is gone from the box, and the new one is either shown or was chosen by its name.
    return findInput(snap.nodes) === null ? null : { state: "switched" };
  };
  try {
    /** Opens a row: a click from outside only marks a list's row, so Enter follows while it is still there. */
    const open = async (find: () => UiaNode | undefined): Promise<void> => {
      const row = find();
      if (row === undefined) return;
      await press(row);
      // The project itself has come up in the meantime: it is opened instead of a box to look for its folder.
      if (find !== entry && entry() !== undefined) return open(entry);
      const still = find();
      if (still?.type !== "ListItem" || norm(still.name) !== norm(row.name)) return;
      // The list may have been filled anew since: the row is marked again right before the key.
      await driver.invoke(win, snap.seq, still.id, { background: true }).catch(() => undefined);
      await pressUnseen(driver, win, "ENTER");
      await pause();
      snap = await driver.snapshot(win);
    };
    await press(switcher);
    // The projects are added to the list a moment after it opens.
    for (let last = -1, i = 0; settleMs >= 400 && i < 24 && entry() === undefined; i++) {
      const list = snap.nodes.filter((n) => CLICKABLE.has(n.type) && drawn(n));
      const rows = list.length;
      // A list that shows nothing but its "add" row is still being filled (OpenCode's took 2.5 s): pressing that row opens a folder box for nothing.
      // (The window's own "System" menu is no row of it.)
      const items = list.filter((n) => n.type === "ListItem" || (n.type === "MenuItem" && norm(n.name) !== "System"));
      const filling = items.length > 0 && items.every((n) => ADD_PROJECT.test(norm(n.name)));
      if (rows === last && i >= (filling ? 20 : 5)) break;
      last = rows;
      await wait(250);
      snap = await driver.snapshot(win);
    }
    if (entry() !== undefined) {
      opts.onStep?.("chose the project " + baseName(folder));
      await open(entry);
      return (await moved()) ?? refused;
    }
    // No project at all is as good as a folder of its own, and leaves nothing behind in the app.
    const outside = () => snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && drawn(n) && NO_PROJECT.test(norm(n.name)));
    if (outside() !== undefined) {
      opts.onStep?.("chose no project");
      await open(outside);
      return (await moved()) ?? refused;
    }
    // Never the switcher itself ("Choose project"): pressed again it closes its list.
    const adds = snap.nodes.filter((n) => CLICKABLE.has(n.type) && n.enabled && drawn(n) && norm(n.name) !== norm(switcher.name) && ADD_PROJECT.test(norm(n.name)));
    const add = adds.find((n) => /^(add|open|browse)/i.test(norm(n.name))) ?? adds[0];
    if (add === undefined) return refused;
    opts.onStep?.('pressed "' + norm(add.name).slice(0, 40) + '"');
    await open(() => snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && drawn(n) && norm(n.name) === norm(add.name)));
    const until = Date.now() + (opts.dialogMs ?? 15_000);
    let typed = false;
    do {
      if (opts.signal?.aborted === true) return refused;
      // A Windows folder box, else the app's own: a field for the path, then the folder it lists.
      const dialog = await (opts.native ?? driver).chooseFolder?.(win, folder).catch(() => ({ chosen: false }));
      if (dialog?.chosen === true) {
        opts.onStep?.("chose the project folder " + folder);
        await pause();
        const done = await moved();
        if (done !== null) return done;
      }
      snap = await driver.snapshot(win);
      const found = entry();
      if (found !== undefined) {
        await open(entry);
        const done = await moved();
        if (done !== null) return done;
      }
      const box = snap.nodes.find((n) => (n.type === "Edit" || n.type === "ComboBox") && n.enabled && drawn(n) && FOLDER_BOX.test(n.name));
      if (!typed && box !== undefined) {
        typed = true;
        await driver.insert(win, snap.seq, box.id, folder, "value").catch(() => undefined);
      }
      await pause();
    } while (Date.now() < until);
    return refused;
  } finally {
    // Whatever is still open over the chat is closed again.
    const left = await driver.snapshot(win).catch(() => null);
    if (left !== null && findInput(left.nodes) === null) await driver.press(win, "ESCAPE").catch(() => undefined);
  }
}
