/**
 * Per-app discovery: which providers, models and effort/reasoning levels each installed AI app or CLI
 * supports. Everything is read from the app itself, read-only:
 *
 * - its own listing (`opencode models`) and its `--help` / `--version`, through a fixed allow-list of
 *   commands (see `allowed`): nothing else is ever run, and no command calls a model;
 * - its config and cache files, by field name (provider, model, effort), through the same redaction
 *   rules as configs.ts: credential-named fields are never read, only picked fields are.
 *
 * Nothing here needs the network. An app that cannot be read adds a warning and an empty field, never an error.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { unwrapShim } from "../agents.js";
import { readCli } from "../cli-reads.js";
import { parseJsonc, readText, rec, str } from "./configs.js";
import { safeUrl, scrubString } from "./redact.js";
import type { AppModelEntry, AppProfile, InstalledApp } from "./types.js";

type AppExec = (file: string, args: string[], timeoutMs: number) => Promise<string | null>;

export interface AppsContext {
  home: string;
  env: NodeJS.ProcessEnv;
  installed: InstalledApp[];
  exec: AppExec;
  timeoutMs: number;
}

/**
 * How long one `--version`, `--help` or model listing may take. Agents start slowly: measured on a real machine, aider and Hermes need
 * 13 to 14 s for `--version`, Cline and Gemini 5 to 6 s. A 4 s limit made every one of them look empty.
 */
export const APP_COMMAND_TIMEOUT_MS = 25_000;

/** Models listed per app, so a router with hundreds of OpenRouter models stays a small report. */
export const MAX_APP_MODELS = 400;

/** The default runner: execFile with no shell; npm `.cmd` shims are resolved to what they start. */
export const realAppExec: AppExec = async (file, args, timeoutMs) => {
  // Kept until the program changes, a model list for a day: the report is made at every start.
  const text = await readCli(file, args, async () => (await startApp(file, args, timeoutMs)) ?? "", { listing: args[0] === "models" });
  return text === "" ? null : text;
};
const startApp: AppExec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      const shim = unwrapShim(file);
      if (/\.(cmd|bat)$/i.test(file) && shim === null) return resolve(null);
      const [command, argv] = shim !== null ? [shim.command, [...shim.prefix, ...args]] : [file, args];
      execFile(command, argv, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4_000_000, encoding: "utf-8" }, (err, stdout, stderr) => {
        const out = String(stdout) + (String(stdout).trim() === "" ? String(stderr) : "");
        resolve(err !== null && out.trim() === "" ? null : out);
      });
    } catch {
      resolve(null);
    }
  });

/** The only commands this module runs: help and version for any app, and a model listing for apps that have one. */
const LISTING: Record<string, string[]> = { opencode: ["models"] };
export function allowed(appId: string, args: string[]): boolean {
  const joined = args.join(" ");
  return joined === "--help" || joined === "--version" || LISTING[appId]?.join(" ") === joined;
}

async function run(ctx: AppsContext, app: InstalledApp, args: string[], profile: AppProfile): Promise<string | null> {
  if (!allowed(app.id, args)) throw new Error("command not on the allow-list: " + args.join(" "));
  let out: string | null = null;
  try { out = await ctx.exec(app.path, args, ctx.timeoutMs); } catch { out = null; }
  if (out === null) profile.warnings.push("`" + app.id + " " + args.join(" ") + "` gave no output.");
  else profile.read.push(app.id + " " + args.join(" "));
  return out === null ? null : out.slice(0, 2_000_000);
}

const LEVEL = /^[a-z][a-z0-9-]{1,14}$/;
const NEWLINE = /\r?\n/;

/** Help text as one string per option: a wrapped description is joined to its option line. */
function optionBlocks(help: string): string[] {
  const blocks: string[] = [];
  for (const line of help.split(NEWLINE)) {
    if (/^\s*-/.test(line) || blocks.length === 0) blocks.push(line.trim());
    else blocks[blocks.length - 1] += " " + line.trim();
  }
  return blocks;
}

/** Effort levels a help text names for a reasoning / effort / thinking option: "(low, medium, high)", "[choices: a, b]", "{a,b}", "<a|b>". */
export function effortFromHelp(help: string): string[] {
  const levels = (body: string): string[] | null => {
    const tokens = body.replace(/^(?:choices?|one of|values?)\s*:?\s*/i, "").split(/\s*[,|/]\s*(?:or\s+)?|\s+or\s+/).map((t) => t.trim().replace(/^["'`]|["'`]$/g, "").toLowerCase()).filter((t) => t !== "");
    return tokens.length >= 2 && tokens.length <= 10 && tokens.every((t) => LEVEL.test(t)) ? [...new Set(tokens)] : null;
  };
  for (const raw of optionBlocks(help)) {
    // Only the option's OWN entry: its flag opens the block. The usage summary at the top of a help text lists every option and every
    // choice list on wrapped lines, so a group from another option (aider's map-refresh, Hermes' subcommands) would be taken for this one.
    if (!/^(?:-[a-z],?\s*)?--(?:reasoning-effort|effort|reasoning|thinking-?(?:level|effort))\b/i.test(raw)) continue;
    const group = /\(([^()]+)\)|\[choices?:\s*([^\]]+)\]|\{([^{}]+)\}|<([^<>]+)>/gi;
    for (const m of raw.matchAll(group)) {
      const found = levels(m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
      if (found !== null) return found;
    }
    // A list in plain words: "Reasoning effort for this invocation: none, minimal, low, medium, high, or ultra."
    const prose = /(?:effort|reasoning|thinking)[^:.\n]*:\s*((?:[a-z][a-z0-9-]*\s*,\s*(?:or\s+)?)+[a-z][a-z0-9-]*)/i.exec(raw);
    const found = prose === null ? null : levels(prose[1]!);
    if (found !== null) return found;
  }
  return [];
}

/** Model aliases a `--model` help line names in quotes: "alias ... (e.g. 'sonnet' or 'opus')". Names with digits are examples of full ids, not aliases. */
export function aliasesFromHelp(help: string): string[] {
  const line = optionBlocks(help).find((l) => /--model\b/.test(l) && /alias/i.test(l));
  if (line === undefined) return [];
  const aliasPart = line.slice(line.toLowerCase().indexOf("alias"));
  const head = aliasPart.split(/\bor a\b|full name/i)[0] ?? "";
  return [...new Set([...head.matchAll(/'([a-z][a-z-]{1,30})'/g)].map((m) => m[1]!))];
}

const versionOf = (out: string | null): string | null => (out === null ? null : /\d+\.\d+(?:\.\d+)?[\w.+-]*/.exec(out)?.[0] ?? null);

function blank(app: { id: string; name: string }, installed: InstalledApp | undefined): AppProfile {
  return { appId: app.id, appName: app.name, installed: installed !== undefined, path: installed?.path ?? null, version: null, providers: [], models: [], modelCount: 0, effortLevels: [], effortSource: null, defaultModel: null, defaultEffort: null, read: [], warnings: [] };
}

function addModel(p: AppProfile, m: AppModelEntry): void {
  const hit = p.models.find((x) => x.id === m.id);
  if (hit !== undefined) {
    if (m.efforts !== undefined && hit.efforts === undefined) hit.efforts = m.efforts;
    return;
  }
  p.modelCount++;
  if (p.models.length < MAX_APP_MODELS) p.models.push(m);
}

function addProvider(p: AppProfile, id: string | null | undefined): void {
  if (id === null || id === undefined || id === "" || !/^[\w.:-]{1,80}$/.test(id)) return;
  if (!p.providers.includes(id)) p.providers.push(id);
}

function setEffort(p: AppProfile, levels: string[], source: NonNullable<AppProfile["effortSource"]>): void {
  const clean = levels.filter((l) => LEVEL.test(l));
  if (clean.length === 0) return;
  // A source closer to the app wins: its own help or cache beats a value only seen in a config file.
  const rank = { "cli-help": 0, cache: 1, config: 2, documented: 3 } as const;
  if (p.effortSource !== null && rank[source] > rank[p.effortSource]) return;
  if (p.effortSource === source) { for (const l of clean) if (!p.effortLevels.includes(l)) p.effortLevels.push(l); return; }
  p.effortLevels = [...new Set(clean)];
  p.effortSource = source;
}

const tilde = (home: string, file: string): string => "~" + file.slice(home.length).replace(/\\/g, "/");

// ---------- OpenCode ----------

async function opencode(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  if (app !== undefined) {
    const out = await run(ctx, app, ["models"], p);
    for (const line of (out ?? "").split(NEWLINE)) {
      const m = /^([A-Za-z0-9._-]+)\/(\S+)$/.exec(line.trim());
      if (m === null) continue;
      addProvider(p, m[1]);
      addModel(p, { id: m[1] + "/" + m[2], provider: m[1]!, source: "cli" });
    }
  }
  const xdg = ctx.env.XDG_CONFIG_HOME;
  const dirs = [path.join(xdg !== undefined && xdg !== "" ? xdg : path.join(ctx.home, ".config"), "opencode"), path.join(ctx.env.APPDATA ?? path.join(ctx.home, "AppData", "Roaming"), "opencode")];
  const variants = new Set<string>();
  for (const dir of dirs) {
    for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) {
      const file = path.join(dir, name);
      const text = await readText(file);
      if (text === null) continue;
      let cfg: Record<string, unknown>;
      try { cfg = rec(parseJsonc(text)); } catch { continue; }
      p.read.push(tilde(ctx.home, file));
      const def = str(cfg.model);
      if (def !== null) { p.defaultModel ??= def; addProvider(p, def.includes("/") ? def.split("/")[0] : null); }
      for (const [pid, praw] of Object.entries(rec(cfg.provider))) {
        addProvider(p, pid);
        const pr = rec(praw);
        const eff = str(rec(pr.options).reasoningEffort) ?? str(rec(pr.options).reasoning_effort);
        if (eff !== null) p.defaultEffort ??= eff;
        for (const [mid, mraw] of Object.entries(rec(pr.models))) {
          const mv = Object.keys(rec(rec(mraw).variants)).filter((v) => LEVEL.test(v));
          for (const v of mv) variants.add(v);
          addModel(p, { id: pid + "/" + mid, provider: pid, source: "config", ...(mv.length > 0 ? { efforts: mv } : {}) });
        }
      }
    }
  }
  // Named variants are how OpenCode exposes reasoning effort (low/medium/high ...) per model.
  if (variants.size > 0) setEffort(p, [...variants], "config");
}

// ---------- Claude Code ----------

async function claudeCode(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  addProvider(p, "anthropic");
  if (app !== undefined) {
    const help = await run(ctx, app, ["--help"], p);
    if (help !== null) {
      setEffort(p, effortFromHelp(help), "cli-help");
      for (const a of aliasesFromHelp(help)) addModel(p, { id: a, provider: "anthropic", source: "cli-help" });
    }
  }
  const file = path.join(ctx.env.CLAUDE_CONFIG_DIR ?? path.join(ctx.home, ".claude"), "settings.json");
  const text = await readText(file);
  if (text === null) return;
  let cfg: Record<string, unknown>;
  try { cfg = rec(parseJsonc(text)); } catch { return; }
  p.read.push(tilde(ctx.home, file));
  const model = str(cfg.model);
  if (model !== null) { p.defaultModel ??= model; addModel(p, { id: model, provider: "anthropic", source: "config" }); }
  const eff = str(cfg.effortLevel) ?? str(cfg.reasoningEffort);
  if (eff !== null) { p.defaultEffort ??= eff; setEffort(p, [eff], "config"); }
  // Only the model-naming and routing switches of the env block, by name; its other entries (tokens) are not touched.
  const env = rec(cfg.env);
  for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]) {
    const m = str(env[k]);
    if (m !== null) addModel(p, { id: m, provider: "anthropic", source: "config" });
  }
  const on = (k: string) => env[k] === "1" || env[k] === 1 || env[k] === true || env[k] === "true";
  if (on("CLAUDE_CODE_USE_BEDROCK")) addProvider(p, "amazon-bedrock");
  if (on("CLAUDE_CODE_USE_VERTEX")) addProvider(p, "google-vertex");
  const base = safeUrl(env.ANTHROPIC_BASE_URL);
  if (base !== null) addProvider(p, "gateway:" + new URL(base).host);
}

// ---------- Codex ----------

async function codex(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  addProvider(p, "openai");
  if (app !== undefined) {
    const help = await run(ctx, app, ["--help"], p);
    if (help !== null) setEffort(p, effortFromHelp(help), "cli-help");
  }
  const dir = ctx.env.CODEX_HOME ?? path.join(ctx.home, ".codex");
  // The model cache the app keeps for itself: slug, display name and the reasoning levels each model supports.
  const cacheFile = path.join(dir, "models_cache.json");
  const cacheText = await readText(cacheFile, 8 * 1024 * 1024);
  if (cacheText !== null) {
    try {
      const list = rec(JSON.parse(cacheText)).models;
      p.read.push(tilde(ctx.home, cacheFile));
      const levels = new Set<string>();
      for (const raw of Array.isArray(list) ? list : []) {
        const m = rec(raw);
        const slug = str(m.slug);
        if (slug === null || m.visibility === "hide") continue;
        const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
          .map((l: unknown) => (typeof l === "string" ? l : str(rec(l).effort)))
          .filter((l): l is string => l !== null && LEVEL.test(l));
        for (const e of efforts) levels.add(e);
        const ctxWin = typeof m.context_window === "number" ? m.context_window : null;
        const provider = slug.includes("/") ? slug.split("/")[0]! : "openai";
        addProvider(p, provider);
        addModel(p, { id: slug, provider, source: "cache", ...(efforts.length > 0 ? { efforts } : {}), contextWindow: ctxWin });
      }
      if (levels.size > 0) setEffort(p, [...levels], "cache");
    } catch { p.warnings.push("Codex's model cache is not valid JSON."); }
  }
  const file = path.join(dir, "config.toml");
  const text = await readText(file);
  if (text !== null) {
    p.read.push(tilde(ctx.home, file));
    let section = "";
    for (const raw of text.split(NEWLINE)) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) continue;
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec !== null) {
        section = sec[1]!.trim();
        if (/^model_providers\./.test(section)) addProvider(p, section.slice("model_providers.".length));
        continue;
      }
      const kv = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/.exec(line);
      if (kv === null || section !== "") continue;
      if (kv[1] === "model") { p.defaultModel ??= kv[2]!; addModel(p, { id: kv[2]!, provider: null, source: "config" }); }
      else if (kv[1] === "model_provider") addProvider(p, kv[2]);
      else if (kv[1] === "model_reasoning_effort") { p.defaultEffort ??= kv[2]!; setEffort(p, [kv[2]!], "config"); }
    }
  }
  // Codex's published reasoning-effort values, used only when neither the help, the cache nor the config named any.
  if (p.effortLevels.length === 0 && app !== undefined) setEffort(p, ["minimal", "low", "medium", "high"], "documented");
}

// ---------- Gemini CLI, aider, and any other installed app ----------

async function gemini(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  addProvider(p, "google");
  if (app !== undefined) { const help = await run(ctx, app, ["--help"], p); if (help !== null) setEffort(p, effortFromHelp(help), "cli-help"); }
  const file = path.join(ctx.home, ".gemini", "settings.json");
  const text = await readText(file);
  if (text === null) return;
  try {
    const cfg = rec(parseJsonc(text));
    p.read.push(tilde(ctx.home, file));
    const m = str(cfg.model) ?? str(rec(cfg.model).name);
    if (m !== null) { p.defaultModel ??= m; addModel(p, { id: m, provider: "google", source: "config" }); }
  } catch { /* malformed config */ }
}

async function aider(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  if (app !== undefined) { const help = await run(ctx, app, ["--help"], p); if (help !== null) setEffort(p, effortFromHelp(help), "cli-help"); }
  for (const name of [".aider.conf.yml", ".aider.conf.yaml"]) {
    const file = path.join(ctx.home, name);
    const text = await readText(file);
    if (text === null) continue;
    p.read.push(tilde(ctx.home, file));
    for (const raw of text.split(NEWLINE)) {
      const m = /^(model|weak-model|editor-model|reasoning-effort)\s*:\s*["']?([^\s"'#]+)["']?/.exec(raw.trim());
      if (m === null) continue;
      if (m[1] === "reasoning-effort") { p.defaultEffort ??= m[2]!; setEffort(p, [m[2]!], "config"); continue; }
      const [prov, ...rest] = m[2]!.split("/");
      const provider = rest.length > 0 ? prov! : null;
      addProvider(p, provider);
      if (m[1] === "model") p.defaultModel ??= m[2]!;
      addModel(p, { id: m[2]!, provider, source: "config" });
    }
  }
}

async function generic(ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined): Promise<void> {
  if (app === undefined) return;
  const help = await run(ctx, app, ["--help"], p);
  if (help !== null) setEffort(p, effortFromHelp(help), "cli-help");
}

const READERS: Record<string, { name: string; read: (ctx: AppsContext, p: AppProfile, app: InstalledApp | undefined) => Promise<void> }> = {
  opencode: { name: "OpenCode", read: opencode },
  "claude-code": { name: "Claude Code", read: claudeCode },
  codex: { name: "Codex", read: codex },
  "gemini-cli": { name: "Gemini CLI", read: gemini },
  aider: { name: "aider", read: aider },
};

/**
 * Profiles every installed app, plus the apps this module can read a config for even when the program was not
 * found (so a config-only install still shows what it is set to use). One app that fails never stops the rest.
 */
export async function scanApps(ctx: AppsContext, sink: AppProfile[] = []): Promise<AppProfile[]> {
  const byId = new Map(ctx.installed.map((a) => [a.id, a]));
  const ids = [...new Set([...ctx.installed.map((a) => a.id), ...Object.keys(READERS)])];
  // `sink` is filled as each app finishes, so a caller that stops waiting still keeps what was read.
  const out = sink;
  // At most five agent commands run at once: a dozen slow-starting agents must not saturate the machine.
  const MAX_CONCURRENT = 5;
  let active = 0;
  const waiting: Array<() => void> = [];
  const rawExec = ctx.exec;
  ctx = { ...ctx, exec: async (file, args, t) => {
    if (active >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { return await rawExec(file, args, t); } finally { active--; waiting.shift()?.(); }
  } };
  await Promise.all(ids.map(async (id) => {
    const app = byId.get(id);
    const reader = READERS[id];
    const p = blank({ id, name: app?.name ?? reader?.name ?? id }, app);
    try {
      // The version and the reader are independent, and each may take many seconds in a slow-starting agent: side by side.
      await Promise.all([
        (async () => {
          if (app !== undefined) p.version = versionOf(await run(ctx, app, ["--version"], p));
        })(),
        (reader?.read ?? generic)(ctx, p, app),
      ]);
    } catch (e) {
      p.warnings.push("Could not finish reading " + p.appName + ": " + scrubString((e as Error).message));
    }
    // A config-only app with nothing read adds nothing to the report.
    if (app === undefined && p.read.length === 0) return;
    if (app === undefined) p.warnings.push(p.appName + " was not found on PATH; its config file was read.");
    out.push(p);
  }));
  return out.sort((a, b) => a.appId.localeCompare(b.appId));
}
