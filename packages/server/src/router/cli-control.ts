/**
 * The generic AppControl for a CLI agent. Nothing here names an agent: what an app can do is read from its OWN `--help` text, and
 * what it offers from its own model listing / cache (the model pool and inventory/apps.ts discovery).
 *
 *  - session name: an option named --name / --session-name / --title / --label that takes a value is the app's way to name a session;
 *    passed only when the help lists it (like the ephemeral flags in run-sandbox.ts). Resume flags stay forbidden (forbiddenIn).
 *  - model: the agent definition's `modelArgs` (a flag its help documents).
 *  - effort: an option named --effort / --reasoning-effort / --reasoning / --thinking(-level) / --variant with a list of levels, or, when
 *    the help documents `-c, --config <key=value>`, the config override for the effort key (CONFIG_EFFORT_KEYS).
 */
import crypto from "node:crypto";
import type { CliAgentDef } from "../agents.js";
import { effortRank, type AppCapabilities, type AppControl, type AppModel, type AppSession, type SelectResult } from "./control.js";
import { forbiddenIn } from "./run-sandbox.js";

export interface HelpOption {
  /** Every spelling in the order the help gives them (`-n`, `--name`). */
  flags: string[];
  long: string | null;
  /** The option takes a value (a metavar like <name> / NAME, or [string]). Go-style helps with no metavar are not guessed. */
  takesValue: boolean;
  /** The option's text, wrapped lines joined. */
  body: string;
}

/** Options of a help text, one entry per option block, whatever the layout (argparse, commander, yargs, clap, go flag). */
export function parseHelpOptions(help: string): HelpOption[] {
  const blocks: string[] = [];
  for (const line of help.split(/\r?\n/)) {
    if (/^\s{0,8}-{1,2}[A-Za-z]/.test(line)) blocks.push(line.trim());
    else if (blocks.length > 0 && /^\s+\S/.test(line)) blocks[blocks.length - 1] += " " + line.trim();
    else if (line.trim() === "") blocks.push("");
  }
  const out: HelpOption[] = [];
  for (const block of blocks) {
    if (!block.startsWith("-")) continue;
    // The flags part: up to two spaces in a row (columns), or the whole line when the text is on the next line (clap).
    const head = block.split(/\s{2,}/)[0]!;
    const flags = [...head.matchAll(/(?:^|[\s,|])(--?[A-Za-z][\w-]*)/g)].map((m) => m[1]!);
    if (flags.length === 0) continue;
    const metavar = /--?[A-Za-z][\w-]*[ =]?(?:<[^>]+>|\[[^\]-][^\]]*\]|[A-Z][A-Z_]{1,})/.test(head) || /\[(?:string|number)\]/.test(block);
    out.push({ flags, long: flags.find((f) => f.startsWith("--")) ?? null, takesValue: metavar, body: block });
  }
  return out;
}

const NAME_OPTION = /^--(?:session-)?name$|^--title$|^--label$/;
/** The option that names a NEW session, or null. An option whose text is about resuming (a name to resume by) is not one. */
export function detectNameOption(help: string): HelpOption | null {
  for (const o of parseHelpOptions(help)) {
    if (o.long === null || !NAME_OPTION.test(o.long) || !o.takesValue) continue;
    const text = o.body.replace(/^.*?\s{2,}/, "");
    if (/^(?:resume|continue|load|restore)\b/i.test(text)) continue;
    return o;
  }
  return null;
}

const EFFORT_OPTION = /^--(?:reasoning-effort|effort|reasoning|thinking(?:-?level|-?effort)?|variant)$/;
const LEVEL = /^[a-z][a-z0-9-]{1,14}$/;

/** The levels a text lists: "(low|medium)", "(low, medium)", "[possible values: a, b]", "{a,b}", "<a|b>", "a|b|c", "e.g., high, max", or "...: a, b, or c". */
export function levelsFromText(text: string): string[] {
  const clean = (body: string): string[] | null => {
    const tokens = body
      .replace(/^(?:possible values|choices?|one of|values?|e\.g\.?)\s*:?\s*,?\s*/i, "")
      .split(/\s*[,|/]\s*(?:or\s+)?|\s+or\s+/)
      .map((t) => t.trim().replace(/^["'`]|["'`]$/g, "").replace(/[.;]$/, "").toLowerCase())
      .filter((t) => t !== "");
    return tokens.length >= 2 && tokens.length <= 10 && tokens.every((t) => LEVEL.test(t)) ? [...new Set(tokens)] : null;
  };
  for (const m of text.matchAll(/\[(?:possible values|choices?):\s*([^\]]+)\]|\(([^()]+)\)|\{([^{}]+)\}|<([^<>]+)>/gi)) {
    const found = clean(m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
    if (found !== null) return found;
  }
  const pipes = /\b[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*){1,9}\b/.exec(text);
  if (pipes !== null) {
    const f = clean(pipes[0]);
    if (f !== null) return f;
  }
  const eg = /e\.g\.,?\s*((?:[a-z][a-z0-9-]*\s*,\s*(?:or\s+)?)+[a-z][a-z0-9-]*)/i.exec(text);
  if (eg !== null) {
    const f = clean(eg[1]!);
    if (f !== null) return f;
  }
  const prose = /(?:effort|reasoning|thinking)[^:.\n]*:\s*((?:[a-z][a-z0-9-]*\s*,\s*(?:or\s+)?)+[a-z][a-z0-9-]*)/i.exec(text);
  if (prose !== null) {
    const f = clean(prose[1]!);
    if (f !== null) return f;
  }
  return [];
}

export interface EffortOption {
  kind: "flag" | "config";
  /** `--effort`, or for a config override the option that carries it (`-c`). */
  flag: string;
  /** The config key, for kind "config". */
  key?: string;
  /** Levels the help itself lists; empty when it lists none (then they come from the app's model listing). */
  levels: string[];
}

/** Config keys an app's `-c key=value` override accepts for effort, when its help documents such an override. One table, edit here. */
export const CONFIG_EFFORT_KEYS: readonly string[] = ["model_reasoning_effort"];

export function detectEffortOption(help: string): EffortOption | null {
  const options = parseHelpOptions(help);
  for (const o of options) {
    if (o.long === null || !EFFORT_OPTION.test(o.long) || /\[boolean\]/.test(o.body)) continue;
    const levels = levelsFromText(o.body);
    // A bare switch ("show thinking blocks") is not an effort option: it needs a value or a list of levels.
    if (!o.takesValue && levels.length === 0) continue;
    return { kind: "flag", flag: o.long, levels };
  }
  const config = options.find((o) => o.long === "--config" && o.takesValue && /key\s*=\s*value|key=value|config\.toml|override/i.test(o.body));
  if (config !== undefined) return { kind: "config", flag: config.flags.includes("-c") ? "-c" : "--config", key: CONFIG_EFFORT_KEYS[0]!, levels: [] };
  return null;
}

export interface CliModelInfo {
  id: string;
  label: string;
  usable?: boolean;
  lockedReason?: string;
  efforts?: string[];
}

export interface CliControlDeps {
  def: CliAgentDef;
  /** The app's own help text (cached by the caller). */
  help: () => Promise<string>;
  /** Models the app lists for this user (the model pool / inventory), as the app names them. */
  models: () => Promise<CliModelInfo[]>;
  /** Efforts the app documents outside its help (its model cache, config): used when the help lists no levels. */
  profileEfforts?: () => Promise<string[]>;
  /** The connected way in: whether it lets the app act itself, and its inline limit. */
  way: () => { acts: boolean; inline: boolean; structured: boolean } | null;
  /** "Require harness-owned writes" allows this app to edit files itself. */
  mayActDirectly: () => boolean;
}

/** A title safe to put on a command line: no shell characters, no line breaks. */
export const argSafeTitle = (title: string): string => title.replace(/["%&|<>^`$\\\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

export class CliControl implements AppControl {
  readonly appId: string;
  constructor(private readonly deps: CliControlDeps) {
    this.appId = deps.def.id;
  }

  async capabilities(): Promise<AppCapabilities> {
    const way = this.deps.way();
    // Files and terminal are the app's own only when it is used in its acting mode AND the user allowed direct access; otherwise it is
    // in text-command mode and Harness-Studio does every file and command (the bridge).
    const acting = way?.acts === true && this.deps.mayActDirectly();
    return { files: acting, terminal: acting, web: false, images: false, structuredTools: way?.structured === true, maxInputChars: way?.inline === true ? 28_000 : null, persistentChat: false, source: "help" };
  }

  async newSession(opts: { title: string; signal?: AbortSignal }): Promise<AppSession> {
    const help = await this.deps.help();
    const name = detectNameOption(help);
    const title = argSafeTitle(opts.title);
    const launchArgs = name !== null && title !== "" ? [name.long!, title] : [];
    // Resume flags are forbidden whoever builds the line; a name flag the policy forbids is not used.
    const args = forbiddenIn(this.appId, launchArgs).length === 0 ? launchArgs : [];
    return { sessionId: "cli-" + crypto.randomUUID(), title: opts.title, titledByApp: args.length > 0, fresh: true, ...(args.length > 0 ? { launchArgs: args } : {}) };
  }

  /** Efforts the app accepts for one model: its own per-model list, else the help's list, else what its cache documents. */
  private async effortsFor(model: CliModelInfo | undefined, option: EffortOption | null): Promise<string[]> {
    if (option === null) return [];
    if (model?.efforts !== undefined && model.efforts.length > 0) return model.efforts;
    if (option.levels.length > 0) return option.levels;
    return (await this.deps.profileEfforts?.()) ?? [];
  }

  async listModels(): Promise<AppModel[] | null> {
    const list = await this.deps.models();
    if (list.length === 0) return null;
    const option = detectEffortOption(await this.deps.help());
    return Promise.all(
      list.map(async (m) => {
        const efforts = await this.effortsFor(m, option);
        return { id: m.id, label: m.label, usable: m.usable !== false, ...(m.lockedReason !== undefined ? { lockedReason: m.lockedReason } : {}), ...(efforts.length > 0 ? { effortLevels: efforts } : {}) };
      }),
    );
  }

  async select(opts: { model?: string; effort?: string }): Promise<SelectResult> {
    const notes: string[] = [];
    const launchArgs: string[] = [];
    let selected: string | null = null;
    let effort: string | null = null;
    const list = await this.deps.models();
    if (opts.model !== undefined && opts.model !== "default") {
      const found = list.find((m) => m.id === opts.model);
      if (found === undefined) notes.push("the app does not list model " + opts.model + ": its own current model is used");
      else if (found.usable === false) notes.push("model " + opts.model + " is not usable (" + (found.lockedReason ?? "locked") + "): its own current model is used");
      else if (this.deps.def.modelArgs === undefined) notes.push(this.deps.def.name + " has no model option: its own current model is used");
      else {
        launchArgs.push(...this.deps.def.modelArgs(opts.model));
        selected = opts.model;
      }
    }
    if (opts.effort !== undefined) {
      const option = detectEffortOption(await this.deps.help());
      const model = list.find((m) => m.id === (selected ?? opts.model));
      const levels = await this.effortsFor(model, option);
      const same = levels.find((l) => l.toLowerCase() === opts.effort!.toLowerCase());
      if (option === null) notes.push("the app's help lists no effort option: none set");
      else if (same === undefined || effortRank(opts.effort) === null) notes.push("effort " + opts.effort + " is not one the app lists" + (levels.length > 0 ? " (" + levels.join(", ") + ")" : "") + ": none set");
      else {
        launchArgs.push(...(option.kind === "flag" ? [option.flag, same] : [option.flag, option.key + "=" + same]));
        effort = same;
      }
    }
    const ok = (opts.model === undefined || selected !== null) && (opts.effort === undefined || effort !== null);
    return { ok, selected, effort, ...(notes.length > 0 ? { note: notes.join("; ") } : {}), ...(launchArgs.length > 0 ? { launchArgs } : {}) };
  }
}
