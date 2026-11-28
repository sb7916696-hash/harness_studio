/**
 * Apps that work inside a project show which one by their message box. A prompt must never land in one of the user's projects (or in a
 * whole drive), so such an app is moved to the harness's own folder first, and when that cannot be done nothing is sent.
 * Generic: nothing here names an app. An app that shows no project there is left as it is.
 */
import type { DesktopDriver, DesktopWindow, UiaNode, WindowSnapshot } from "./driver.js";
import { findInput, norm } from "./heuristics.js";

/** How far from the message box, in pixels, the project an app works in is shown. */
const NEAR_PX = 160;
/** A Windows folder or drive as an app writes it ("C:", "C:\work", "M thing C:\thing"). */
const DRIVE_PATH = /(^|[\s"'(])[a-z]:([\\/]|$)/i;
const CLICKABLE = new Set(["Button", "SplitButton", "ComboBox", "MenuItem", "ListItem", "Hyperlink", "TabItem"]);
const ADD_PROJECT = /^(add|open|new|choose|select|pick|browse( for)?)( a| an| the)?( existing| local)? (project|folder|directory|workspace)\b/i;
const FOLDER_BOX = /folder|directory|path|project|search/i;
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

/** The labels by the message box that show a folder. */
export function projectLabels(nodes: UiaNode[]): UiaNode[] {
  const input = findInput(nodes)?.node;
  if (input === undefined) return [];
  return nodes.filter((n) => n.id !== input.id && n.type !== "Edit" && n.type !== "Document" && n.code !== true && drawn(n) && n.name.length <= MAX_LABEL && DRIVE_PATH.test(norm(n.name))
    && n.rect[1] <= input.rect[3] + NEAR_PX && n.rect[3] >= input.rect[1] - NEAR_PX);
}

/** Whether the screen shows the wanted folder, another one, or none. */
export function shownProject(nodes: UiaNode[], folder: string): { state: "none" | "own" | "other"; labels: UiaNode[] } {
  const labels = projectLabels(nodes);
  const other = labels.filter((n) => !namesFolder(n.name, folder));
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

/** Moves the app to `folder` when it shows another one. */
export async function ensureOwnProject(driver: DesktopDriver, win: DesktopWindow, folder: string, opts: OwnProjectOptions = {}): Promise<OwnProjectResult> {
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, opts.settleMs ?? 1500));
  let snap: WindowSnapshot = await driver.snapshot(win);
  const first = shownProject(snap.nodes, folder);
  if (first.state !== "other") return { state: first.state };
  const shown = norm(first.labels[0]!.name).slice(0, 80);
  const refused: OwnProjectResult = { state: "refused", shown };
  // The switcher is the control that shows the project.
  const switcher = first.labels.find((n) => CLICKABLE.has(n.type) && n.enabled);
  if (switcher === undefined) return refused;
  const press = async (node: UiaNode) => {
    await driver.invoke(win, snap.seq, node.id, { background: true });
    await pause();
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
    await press(switcher);
    const listed = entry();
    if (listed !== undefined) {
      opts.onStep?.("chose the project " + baseName(folder));
      await press(listed);
      return (await moved()) ?? refused;
    }
    const add = snap.nodes.find((n) => CLICKABLE.has(n.type) && n.enabled && drawn(n) && ADD_PROJECT.test(norm(n.name)));
    if (add === undefined) return refused;
    opts.onStep?.('pressed "' + norm(add.name).slice(0, 40) + '"');
    await press(add);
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
        await press(found);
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
