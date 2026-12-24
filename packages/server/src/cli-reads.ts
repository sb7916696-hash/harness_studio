/**
 * What an installed program says about itself (`--version`, `--help`, its model list), read once and kept.
 *
 * Reading it means starting the program, and at every start of Harness-Studio that was some two hundred programs: each CLI for its
 * version, again for its help, and `agy models` alone starts every MCP server the user has set up in Antigravity (twelve, each with its
 * own cmd and node). An answer is kept until the program's own files change, and a model list for a limited time as well.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unwrapShim } from "./agents.js";

interface Kept { at: number; text: string }

/** A short text about something that went wrong is not what the program has to say: the next start asks it again. */
export const isFailure = (text: string): boolean => text.trim() === "" || (text.trim().length < 400 && /\b(error|exception|failed|failure|fatal|cannot|can't|could not|unable|locked|timed? ?out|not found|denied)\b/i.test(text));

/** The program's files as they are now: its file, what an npm wrapper really starts, and that package's own version file. */
export function programStamp(file: string): string | null {
  const parts: string[] = [];
  const add = (f: string) => {
    const st = fs.statSync(f);
    parts.push(f + "|" + st.size + "|" + Math.round(st.mtimeMs));
  };
  try {
    add(file);
    const shim = unwrapShim(file);
    const target = shim === null ? null : (shim.prefix[0] ?? shim.command);
    if (target !== null) {
      add(target);
      // An update can leave the wrapper and a small start script as they were; the package's version file always changes.
      for (let dir = path.dirname(target), up = 0; up < 4; dir = path.dirname(dir), up++) {
        if (!fs.existsSync(path.join(dir, "package.json"))) continue;
        add(path.join(dir, "package.json"));
        break;
      }
    }
    return parts.join(";");
  } catch {
    return null;
  }
}

export class CliReads {
  private kept: Record<string, Kept> | null = null;
  private readonly running = new Map<string, Promise<string>>();

  constructor(private readonly file: string | null, private readonly now: () => number = Date.now) {}

  private load(): Record<string, Kept> {
    if (this.kept !== null) return this.kept;
    let read: Record<string, Kept> = {};
    if (this.file !== null) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, Kept>;
        if (typeof parsed === "object" && parsed !== null) read = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v?.at === "number" && typeof v.text === "string" && !isFailure(v.text)));
      } catch { /* a cache */ }
    }
    return (this.kept = read);
  }

  /** The kept answer when the program is unchanged (and it is not older than `maxAgeMs`), else a fresh one. An empty answer or an error is not kept. */
  async read(program: string, args: string[], fresh: () => Promise<string>, maxAgeMs = Infinity): Promise<string> {
    const stamp = programStamp(program);
    if (stamp === null) return fresh();
    const key = stamp + "|" + args.join(" ");
    const known = this.load()[key];
    if (known !== undefined && this.now() - known.at < maxAgeMs) return known.text;
    const already = this.running.get(key);
    if (already !== undefined) return already;
    const work = fresh().then((text) => {
      if (!isFailure(text)) this.keep(program, args, key, text);
      return text;
    }).finally(() => this.running.delete(key));
    this.running.set(key, work);
    return work;
  }

  private keep(program: string, args: string[], key: string, text: string): void {
    const kept = this.load();
    // What an older version of this program said is dropped.
    for (const k of Object.keys(kept)) if (k !== key && k.startsWith(program + "|") && k.endsWith("|" + args.join(" "))) delete kept[k];
    kept[key] = { at: this.now(), text };
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(kept));
      fs.renameSync(tmp, this.file);
    } catch { /* a cache */ }
  }
}

/** Tests start what they stand in for every time. */
export const cliReads: CliReads | null = process.env.VITEST !== undefined ? null : new CliReads(path.join(os.homedir(), ".harness", "cache", "cli-reads.json"));

/** A model list is read again after this long even when the program did not change (the provider may have). */
export const LIST_MAX_AGE_MS = 24 * 60 * 60_000;

/** `fresh` run only when nothing usable is kept. A model list (`listing`) is kept for a day, everything else until the program changes. */
export function readCli(program: string, args: string[], fresh: () => Promise<string>, opts: { listing?: boolean; again?: boolean } = {}): Promise<string> {
  if (cliReads === null) return fresh();
  return cliReads.read(program, args, fresh, opts.again === true ? 0 : opts.listing === true ? LIST_MAX_AGE_MS : Infinity);
}
