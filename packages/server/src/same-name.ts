/**
 * Two programs can carry nearly the same name (ChatGPT and ChatGPT Classic) and even the same file name, and still be two apps. What
 * tells them apart: the Store package or folder they are installed in, and the name they were installed under.
 */
import path from "node:path";

/** A program's file without what an update changes (the version in a Store package's folder, a Squirrel `app-1.2.3` folder). */
export function programKey(file: string): string {
  return file.trim().toLowerCase().replace(/\//g, "\\")
    .replace(/(\\windowsapps\\[^\\_]+)_[^\\]*/, "$1")
    .replace(/\\app-\d+(?:\.\d+)*[^\\]*(?=\\)/, "");
}

/** The Store package a program belongs to, or null. */
export const packageOf = (file: string): string | null => /\\windowsapps\\([^\\_]+)_[^\\]*\\/i.exec(file.replace(/\//g, "\\"))?.[1]?.toLowerCase() ?? null;

const isFull = (file: string): boolean => /[\\/]/.test(file);

/** Whether a window's program is this app's. A window that tells no folder is judged by its file name. */
export function isProgramOf(windowExe: string, appPath: string): boolean {
  if (windowExe === "") return false;
  return isFull(windowExe) ? programKey(windowExe) === programKey(appPath) : windowExe.toLowerCase() === path.win32.basename(appPath).toLowerCase();
}

/** The windows of one app, when another program has the same file name; without a path every window is kept. */
export const ownWindows = <W extends { exePath: string }>(windows: W[], appPath: string | undefined): W[] => (appPath === undefined ? windows : windows.filter((w) => isProgramOf(w.exePath, appPath)));

/** A name without what does not make it another app: a version, "(User)", "x64", "Desktop", "for Windows". */
export const plainName = (name: string): string => name.toLowerCase()
  .replace(/\([^)]*\)/g, " ")
  .replace(/\bv?\d+(?:\.\d+)+\S*/g, " ")
  .replace(/\b(?:x64|x86|arm64|64-?bit|32-?bit|desktop|app|for windows|windows|microsoft)\b/g, " ")
  .replace(/[^\p{L}\p{N}]+/gu, " ")
  .trim();

export interface NamedProgram<T> {
  /** The name it was installed under. */
  name: string;
  file: string;
  from: T;
}

export interface Install<T> {
  name: string;
  file: string;
  key: string;
  members: T[];
}

/** The folder a program is installed in, whatever version is there. */
const homeOf = (file: string): string => packageOf(file) ?? path.win32.dirname(programKey(file));

const inside = (a: string, b: string): boolean => a === b || a.startsWith(b + "\\") || b.startsWith(a + "\\");

/**
 * The different apps among programs that all matched one known app. One app is often found several times (a shortcut, an uninstall entry,
 * the Store), so two programs are different only when they live apart AND either their names differ or both are Store packages of their own.
 */
export function installsOf<T>(programs: Array<NamedProgram<T>>): Array<Install<T>> {
  const out: Array<Install<T>> = [];
  for (const p of programs) {
    const plain = plainName(p.name);
    if (plain === "") continue;
    const home = homeOf(p.file);
    const same = out.find((o) => {
      if (inside(homeOf(o.file), home)) return true;
      const bothPackaged = packageOf(o.file) !== null && packageOf(p.file) !== null;
      return plainName(o.name) === plain && !bothPackaged;
    });
    if (same !== undefined) same.members.push(p.from);
    else out.push({ name: p.name, file: p.file, key: programKey(p.file), members: [p.from] });
  }
  return out;
}
