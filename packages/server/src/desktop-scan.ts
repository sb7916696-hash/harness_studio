/**
 * Finds every AI app on this machine and says, for each one, how Harness-Studio can reach it and
 * why not when it can't.
 *
 * Detection is generic: uninstall entries, App Paths, Start Menu shortcuts (resolved to
 * their targets), install folders, PATH, npm globals, config folders and running processes
 * are all read, then matched against `app-registry.json` by keywords. Anything AI-like that
 * no entry claims is still listed, as an unrecognized candidate, so an app the registry
 * doesn't know is never silently skipped.
 *
 * Finding an app doesn't make it connected. "Connected" needs proof from this session: a
 * CLI that streamed a reply to a test prompt, or a local server that answered.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import registryJson from "./app-registry.json" with { type: "json" };
import type { RegistryDesktop } from "./router/desktop/desktop-agent.js";
import { isWindowProgram } from "./router/desktop/program-kind.js";
import { installsOf, isProgramOf, packageOf, plainName, type Install } from "./same-name.js";
import { CLI_AGENTS, commandDirs, findCliAgents, type FoundCliAgent } from "./agents.js";

const run = promisify(execFile);

export type AppKind = "cli" | "gui" | "both" | "runtime";
export type ReasonCode =
  | "CONNECTED"
  | "READY_NOT_TESTED"
  | "NOT_INSTALLED_BUT_REFERENCED"
  | "INSTALLED_NOT_ON_PATH"
  | "NOT_LOGGED_IN"
  | "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE"
  | "MCP_CONFIG_NOT_FOUND"
  | "HEADLESS_COMMAND_FAILED"
  | "QUOTA_REACHED"
  | "MODEL_NOT_AVAILABLE"
  | "PORT_UNREACHABLE"
  | "PROVIDER_NOT_RUNNING"
  | "TIMEOUT"
  | "UNRECOGNIZED_CANDIDATE";

/**
 * Whether Harness-Studio has a working control interface to an app. Separate from `status` (which the shared schema fixes), so it can be
 * exact: UNCONNECTABLE means no transport (ACP, local HTTP, headless CLI, UI-Automation desktop) can drive the app, and why is in
 * `connectabilityNote`. NEEDS_CONSENT is only the state of a desktop app the USER switched off (desktop control is allowed by default, owner decision).
 */
export type Connectability = "CONNECTED" | "CONNECTABLE" | "NEEDS_CONSENT" | "NEEDS_ATTENTION" | "UNCONNECTABLE" | "UNKNOWN";

export type Transport = "CLI-ACP" | "LOCAL-HTTP" | "CLI-HEADLESS" | "MCP-WORKER" | "ASSISTED" | "DESKTOP";

export interface RegistryApp {
  id: string;
  name: string;
  kind: AppKind;
  match: string[];
  exclude?: string[];
  /** The id of its command-line agent in CLI_AGENTS, when it has one. */
  cli?: string;
  /** The id of its MCP settings file in MCP_APPS, when it has one. */
  mcpApp?: string;
  localHttp?: { url: string; start: string };
  /** A daily allowance of time that starts on the first prompt, such as Freebuff's hour. */
  quotaWindow?: { minutes: number; resets: "daily"; startsOn: "first-prompt" };
  notes?: string;
  verified?: string;
  /**
   * Present when Harness-Studio may chat with the app through its window (router/desktop). Optional per-app data only: the default
   * path works with none. Never code.
   */
  desktop?: RegistryDesktop;
}

export const APP_REGISTRY = registryJson.apps as RegistryApp[];
const KEYWORDS: string[] = registryJson.keywords;
/** Helper programs and leftovers (updaters, half-finished updates) that aren't apps of their own. */
const IGNORE: string[] = registryJson.ignore;

export interface Evidence {
  source: string;
  detail: string;
}

export interface WayResult {
  way: Transport;
  result: "ok" | "failed" | "not tried" | "not available";
  detail: string;
}

export interface DiscoveredApp {
  id: string;
  name: string;
  kind: AppKind;
  path: string | null;
  running: boolean;
  /** Where it was found, for the old UI line. */
  sources: string[];
  evidence: Evidence[];
  /** How Harness-Studio reaches it, best working first. */
  transport: Transport | null;
  status: "connected" | "ready" | "needs attention" | "not connectable" | "candidate";
  reasonCode: ReasonCode;
  humanReason: string;
  fixHint: string;
  ways: WayResult[];
  /** Its command-line agent, when it has one. */
  cli?: { id: string; path: string; offPath: boolean };
  /** Proof from this session, when it was tested. */
  handshake?: Handshake;
  /** Whether any control interface works (see Connectability). Always set by scanDesktopApps. */
  connectability?: Connectability;
  /** One plain sentence behind `connectability`. */
  connectabilityNote?: string;
  /** The known app whose name this one shares, though it is another program (a second app beside ChatGPT, say). */
  alike?: string;
}

export interface Handshake {
  ok: boolean;
  at: number;
  ms: number;
  pid: number | null;
  model: string | null;
  excerpt: string;
  error?: string;
}

export interface ScanProgress {
  step: string;
  done: number;
  total: number;
}

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Leave out the registry, shortcut, npm and process probes (tests). */
  filesOnly?: boolean;
  /** Paths the user added by hand. */
  extraPaths?: string[];
  /** Results of connection tests from this session, by app id. */
  handshakes?: Map<string, Handshake>;
  /** false: skip the install-folder reading that makes the UNCONNECTABLE reason specific (tests). */
  explain?: boolean;
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** What a PowerShell list printed, as rows; nothing usable gives none. */
export function rowsOf<T>(stdout: string): T[] {
  const text = stdout.trim();
  if (text === "") return [];
  try {
    const parsed = JSON.parse(text) as T | T[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * Runs a PowerShell list and reads its rows. PowerShell ends with code 1 when any one place it was given does not exist (a registry key
 * most computers have and this one lacks), although it printed everything else: the rows count, not the code.
 */
let psProblem: string | null = null;
/** Why the last PowerShell list could not be read at all (blocked by a policy or a security program, or missing); null while it works. */
export const powershellProblem = (): string | null => psProblem;
/** Words for a failed run that printed nothing; one that printed rows, or simply found none, did run. */
export function whyNoRows(e: { stdout?: string; stderr?: string; message?: string; killed?: boolean; code?: unknown }): string | null {
  if ((e.stdout ?? "").trim() !== "") return null;
  if (e.killed === true) return "Windows PowerShell did not finish within a minute";
  const said = (e.stderr ?? "").replace(/\s+/g, " ").trim();
  if (typeof e.code === "string") return "Windows PowerShell could not be started (" + e.code + ")";
  return said === "" ? null : said.slice(0, 300);
}

export async function powershellJson<T>(script: string): Promise<T[]> {
  if (process.platform !== "win32") return [];
  // UTF-8, or a user folder with a letter outside the console's old code page comes back as another path.
  const utf8 = "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ";
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", utf8 + script + " | ConvertTo-Json -Depth 3 -Compress"], { encoding: "utf-8", windowsHide: true, timeout: 60_000, maxBuffer: 16_000_000 });
    psProblem = null;
    return rowsOf<T>(stdout);
  } catch (e) {
    psProblem = whyNoRows(e as Parameters<typeof whyNoRows>[0]);
    return rowsOf<T>((e as { stdout?: string }).stdout ?? "");
  }
}

export interface Found {
  where: string;
  /** What is matched against keywords: a name, folder or path. */
  text: string;
  file: string | null;
  running?: boolean;
}

/** Uninstall entries (both registry views, machine and user) and App Paths. */
async function fromRegistry(): Promise<Found[]> {
  const rows = await powershellJson<{ DisplayName?: string | null; InstallLocation?: string | null; DisplayIcon?: string | null; Publisher?: string | null }>(
    "Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | Select-Object DisplayName, InstallLocation, DisplayIcon, Publisher",
  );
  const apps = await powershellJson<{ PSChildName?: string | null; "(default)"?: string | null }>(
    "Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*' -ErrorAction SilentlyContinue | Select-Object PSChildName, '(default)'",
  );
  const exeOf = (icon?: string | null) => (typeof icon !== "string" ? null : icon.replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "")) || null;
  return [
    ...rows.map((r) => ({ where: "uninstall entry", text: [r.DisplayName, r.InstallLocation, r.DisplayIcon, r.Publisher].filter(Boolean).join(" | "), file: exeOf(r.DisplayIcon) ?? r.InstallLocation ?? null })),
    ...apps.map((a) => ({ where: "App Paths", text: [a.PSChildName, a["(default)"]].filter(Boolean).join(" | "), file: a["(default)"] ?? null })),
  ];
}

/** Start Menu shortcuts, resolved to what they open. */
async function fromShortcuts(env: NodeJS.ProcessEnv): Promise<Found[]> {
  const roaming = env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  const roots = [path.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"), path.join(env.ProgramData ?? "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs")];
  // Only folders that exist: given a missing one, Get-ChildItem -Recurse searches the whole folder above it instead.
  const there = roots.filter((r) => fs.existsSync(r));
  if (there.length === 0) return [];
  const rows = await powershellJson<{ Name: string | null; Target: string | null }>(
    "$s = New-Object -ComObject WScript.Shell; Get-ChildItem " + there.map((r) => "'" + r.replace(/'/g, "''") + "'").join(",") + " -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ Name = $_.FullName; Target = $s.CreateShortcut($_.FullName).TargetPath } }",
  );
  return rows.filter((r) => typeof r.Name === "string").map((r) => ({ where: "Start Menu", text: r.Name + " | " + (r.Target ?? ""), file: r.Target || null }));
}

/**
 * The name a Store app shows: its own, unless the manifest only points at a translation; then the package's name without its publisher
 * ("OpenAI.ChatGPT-Desktop").
 */
export function storeName(shown: string | null | undefined, packageName: string): string {
  const own = (shown ?? "").trim();
  return own !== "" && !/^ms-resource:/i.test(own) ? own : packageName.replace(/^[^.]+\.(?=.)/, "");
}

/** Apps from the Microsoft Store (ChatGPT, Claude, Copilot, …): no uninstall entry, and a shortcut that names no program. Their own manifest does. */
async function fromStore(): Promise<Found[]> {
  // Entries Windows keeps out of the Start Menu (a share target, a helper) are no apps of their own.
  const rows = await powershellJson<{ Name: string | null; Shown: string | null; File: string | null }>(
    "Get-AppxPackage | Where-Object { -not $_.IsFramework -and $_.SignatureKind -ne 'System' -and $_.InstallLocation } | ForEach-Object { $p = $_; $m = $null; try { $m = [xml](Get-Content -LiteralPath (Join-Path $p.InstallLocation 'AppxManifest.xml') -Raw -ErrorAction Stop) } catch {}; foreach ($a in @($m.Package.Applications.Application)) { if ($a.Executable -and $a.VisualElements.AppListEntry -ne 'none') { [pscustomobject]@{ Name = $p.Name; Shown = [string]$a.VisualElements.DisplayName; File = (Join-Path $p.InstallLocation $a.Executable) } } } }",
  );
  return rows.filter((r) => typeof r.Name === "string" && typeof r.File === "string" && /\.exe$/i.test(r.File)).map((r) => ({ where: "Microsoft Store", text: storeName(r.Shown, r.Name!) + " | " + r.Name + " | " + r.File, file: r.File }));
}

/** PATH with every folder of `more` it lacks added at the end, so what was found before is still found first. */
export function widerPath(current: string, more: string[], sep: string = path.delimiter): string {
  const key = (d: string) => d.trim().replace(/[\\/]+$/, "").toLowerCase();
  const have = new Set(current.split(sep).map(key));
  const extra: string[] = [];
  for (const d of more) {
    if (key(d) === "" || have.has(key(d))) continue;
    have.add(key(d));
    extra.push(d.trim());
  }
  return [current, ...extra].filter((d) => d !== "").join(sep);
}

/**
 * A program keeps the PATH it was started with: a command line installed since then is invisible to it. The PATH a new terminal would
 * get is read again before each scan, with the usual folders of installers that ask for a new sign-in first.
 */
export async function refreshPath(home = os.homedir()): Promise<void> {
  if (process.platform !== "win32" || process.env.VITEST !== undefined) return;
  const rows = await powershellJson<string | null>("@([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User'))");
  const saved = rows.filter((r): r is string => typeof r === "string").flatMap((r) => r.split(path.delimiter));
  process.env.PATH = widerPath(process.env.PATH ?? "", [...saved, ...commandDirs(home).filter((d) => fs.existsSync(d))]);
}

/** The programs of the Start Menu by the name shown there. */
export async function startMenuPrograms(env: NodeJS.ProcessEnv = process.env): Promise<Array<{ name: string; file: string }>> {
  if (process.platform !== "win32") return [];
  return (await fromShortcuts(env)).filter((f) => typeof f.file === "string" && /\.exe$/i.test(f.file)).map((f) => ({ name: path.win32.basename(f.text.split(" | ")[0]!).replace(/\.lnk$/i, ""), file: f.file! }));
}

async function fromNpm(): Promise<Found[]> {
  try {
    const { stdout } = await (process.platform === "win32" ? run("npm.cmd ls -g --depth=0 --json", { encoding: "utf-8", windowsHide: true, timeout: 30_000, shell: process.env.ComSpec ?? "cmd.exe" }) : run("npm", ["ls", "-g", "--depth=0", "--json"], { encoding: "utf-8", timeout: 30_000 }));
    const deps = (JSON.parse(stdout) as { dependencies?: Record<string, { version?: string }> }).dependencies ?? {};
    return Object.entries(deps).map(([name, info]) => ({ where: "npm global", text: name + "@" + (info.version ?? "?"), file: null }));
  } catch {
    return [];
  }
}

async function fromProcesses(): Promise<Found[]> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Process | Where-Object { $_.Path } | ForEach-Object { $_.Path } | Sort-Object -Unique"], { encoding: "utf-8", windowsHide: true, timeout: 15_000, maxBuffer: 8_000_000 });
      return stdout.split(/\r?\n/).map((p) => p.trim()).filter(Boolean).map((p) => ({ where: "running", text: p, file: p, running: true }));
    }
    const { stdout } = await run("ps", ["-eo", "comm="], { encoding: "utf-8", timeout: 10_000 });
    return stdout.split("\n").map((p) => p.trim()).filter(Boolean).map((p) => ({ where: "running", text: p, file: null, running: true }));
  } catch {
    return [];
  }
}

/** Install folders, config folders and PATH: plain file listings. */
function fromFolders(env: NodeJS.ProcessEnv, home: string, extraPaths: string[]): Found[] {
  const local = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roaming = env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const out: Found[] = [];
  const add = (where: string, entries: string[]) => entries.forEach((e) => out.push({ where, text: e, file: e }));
  if (process.platform === "win32" || env.LOCALAPPDATA !== undefined) {
    add("install folder", [...listDir(local), ...listDir(path.join(local, "Programs"))]);
    add("Program Files", [...listDir(env.ProgramFiles ?? "C:\\Program Files"), ...listDir(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)")]);
    add("app data", listDir(roaming));
    add("Store apps", listDir(path.join(local, "Microsoft", "WindowsApps")));
  }
  if (process.platform === "darwin") add("Applications", [...listDir("/Applications"), ...listDir(path.join(home, "Applications"))]);
  if (process.platform === "linux") add("applications", [...listDir("/usr/share/applications"), ...listDir(path.join(home, ".local", "share", "applications")), ...listDir("/opt")]);
  // Dot-folders in the home folder are where most agents keep settings; a few keep binaries there too.
  add("home config", listDir(home).filter((p) => path.basename(p).startsWith(".")));
  add("home config", ["bin"].flatMap((b) => listDir(path.join(home, ".gemini", b))));
  add("PATH", (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean).flatMap((dir) => listDir(dir).filter((f) => process.platform !== "win32" || /\.(exe|cmd)$/i.test(f))));
  add("added by you", extraPaths);
  return out;
}

const lower = (s: string) => s.toLowerCase();

export function matchApp(text: string, apps: RegistryApp[] = APP_REGISTRY): RegistryApp | undefined {
  // A folder path ends in a separator for matching, so "\programs\antigravity\\" finds the folder itself.
  const t = lower(text) + "\\";
  // The most exact piece decides: a program shown as "ChatGPT" from the package OpenAI.Codex is that package's app, not the one named ChatGPT.
  let best: RegistryApp | undefined;
  let length = 0;
  for (const app of apps) {
    if ((app.exclude ?? []).some((piece) => t.includes(piece))) continue;
    for (const piece of app.match) if (piece.length > length && t.includes(piece)) { best = app; length = piece.length; }
  }
  return best;
}

/** The name an app was installed under, for the places that name it (a Start Menu shortcut's text is its file). */
const titleOf = (f: Found): string => path.win32.basename(f.text.split(" | ")[0]!.trim()).replace(/\.(lnk|exe)$/i, "");

/**
 * The different programs among everything that matched one known window app: the known app first, then others that only share its name.
 * A helper, an updater or an installer's icon is no app.
 */
function programsOf(app: RegistryApp, hits: Found[]): Array<Install<Found>> {
  const named = hits.filter((h) => (h.where === "Microsoft Store" || h.where === "uninstall entry" || h.where === "Start Menu") && h.file !== null && /\.exe$/i.test(h.file)
    && !/\\windows\\installer\\/i.test(h.file) && !IGNORE.some((piece) => lower(titleOf(h) + " " + path.win32.basename(h.file!)).includes(piece)) && isWindowProgram(h.file));
  const installs = installsOf(named.map((h) => ({ name: titleOf(h), file: h.file!, from: h })));
  const want = plainName(app.name);
  const distance = (i: Install<Found>): number => { const n = plainName(i.name); return n === want ? 0 : 1 + Math.abs(n.length - want.length); };
  return installs.sort((a, b) => distance(a) - distance(b) || a.key.localeCompare(b.key));
}

/** True for something that looks like an AI app though no registry entry claims it. */
export function looksLikeAi(text: string): string | null {
  const name = lower(path.basename(text.split(" | ")[0] ?? text));
  for (const word of KEYWORDS) {
    if (word.length <= 3 ? new RegExp("(^|[^a-z])" + word + "([^a-z]|$)").test(name) : name.includes(word)) return word;
  }
  return null;
}

/** Folders and files that only hold settings or caches, so they don't count as an install. */
const isConfigOnly = (f: Found) => f.where === "home config" || f.where === "app data";

/** A program at the top of a folder or one level down (installers keep versions in a sub-folder); a cache buries its tools deeper. */
function holdsProgram(dir: string, levels = 2): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    // A file is itself the program; a folder that may not be read is given the benefit of the doubt.
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return entries.some((n) => (n.isDirectory() ? levels > 1 && holdsProgram(path.join(dir, n.name), levels - 1) : /\.exe$/i.test(n.name)));
}

/** An install-location folder with no program in it: a cache or leftovers under the app's name, not the app. */
const isEmptyShell = (f: Found) => (f.where === "install folder" || f.where === "Program Files") && f.file !== null && !holdsProgram(f.file);

/**
 * A command of the same name is not the app: VS Code's own "copilot.exe" helper is not Microsoft Copilot, and "mcp-for-blender.exe" in a
 * tool cache is not Blender. Found only on PATH or running, an .exe counts for a window app when it is a window program.
 */
const isOnlyCommand = (f: Found) =>
  (f.where === "PATH" || f.where === "running") && f.file !== null && (/\.(cmd|bat|ps1)$/i.test(f.file) || (/\.exe$/i.test(f.file) && !isWindowProgram(f.file)));

/** The coding agents the last scan found, so callers don't look for them again. */
export let lastAgents: FoundCliAgent[] = [];

export async function scanDesktopApps(onProgress: (p: ScanProgress) => void = () => undefined, options: ScanOptions = {}): Promise<DiscoveredApp[]> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  // The system probes are slow (PowerShell, npm), so they run side by side.
  const probes: Array<[string, () => Promise<Found[]> | Found[]]> = [
    ["install folders and PATH", () => fromFolders(env, home, options.extraPaths ?? [])],
    ...(options.filesOnly === true
      ? []
      : ([
          ["the uninstall registry", fromRegistry],
          ["Start Menu shortcuts", () => fromShortcuts(env)],
          ["Microsoft Store apps", fromStore],
          ["npm global packages", fromNpm],
          ["running programs", fromProcesses],
        ] as Array<[string, () => Promise<Found[]>]>)),
  ];
  const total = probes.length + 2;
  let done = 0;
  const pending = new Set(probes.map(([name]) => name));
  const report = () => onProgress({ step: "Reading " + [...pending].join(", "), done, total });
  report();
  const agentsPromise = options.filesOnly === true ? Promise.resolve([] as FoundCliAgent[]) : findCliAgents();
  const lists = await Promise.all(probes.map(async ([name, probe]) => {
    const out = await probe();
    pending.delete(name);
    done++;
    if (pending.size > 0) report();
    return out;
  }));
  const found: Found[] = lists.flat();
  onProgress({ step: "Checking coding agents", done, total });
  const agents = await agentsPromise;
  lastAgents = agents;
  onProgress({ step: "Diagnosing", done: total - 1, total });

  const byId = new Map<string, { app: RegistryApp; hits: Found[] }>();
  const candidates = new Map<string, Found[]>();
  for (const f of found) {
    const app = matchApp(f.text);
    if (app !== undefined && app.kind === "gui" && isOnlyCommand(f)) continue;
    if (app !== undefined) {
      const entry = byId.get(app.id) ?? { app, hits: [] };
      entry.hits.push(f);
      byId.set(app.id, entry);
      continue;
    }
    if (isConfigOnly(f) || f.where === "npm global" && CLI_AGENTS.some((d) => d.commands.some((c) => f.text.includes(c)))) continue;
    const word = looksLikeAi(f.text);
    // A program the user pointed at with "Add app by path" is a candidate whatever its name says: the user said it is one.
    const addedByUser = f.where === "added by you";
    if (!addedByUser && isEmptyShell(f)) continue;
    if ((word !== null || addedByUser) && f.where !== "running" && f.where !== "PATH" && !IGNORE.some((piece) => lower(f.text.split(" | ")[0] ?? "").includes(piece))) {
      const key = lower(path.basename(f.file ?? f.text.split(" | ")[0] ?? f.text)).replace(/\.(exe|lnk|cmd)$/, "");
      candidates.set(key, [...(candidates.get(key) ?? []), f]);
    }
  }

  const results: DiscoveredApp[] = [];
  for (const { app, hits } of byId.values()) results.push(...appsFrom(app, hits, agents, options.handshakes));
  // Every command-line agent is its own entry, next to any desktop app of the same vendor.
  for (const agent of agents) results.push(diagnoseCli(agent, options.handshakes?.get(agent.id)));
  for (const [key, hits] of candidates) {
    if (results.some((r) => r.alike === undefined && (lower(r.name).includes(key) || key.includes(r.id)))) continue;
    const first = hits[0]!;
    // A program the user pointed at is offered whatever its name says; a folder is looked into for its program.
    const addedByUser = hits.some((h) => h.where === "added by you");
    const word = looksLikeAi(first.text);
    const name = first.text.split(" | ")[0]!.split(/[\\/]/).pop()!.replace(/\.(lnk|exe)$/i, "");
    const program = addedByUser && first.file !== null && !/\.exe$/i.test(first.file) ? programIn(first.file, name) : first.file;
    results.push({
      id: "candidate:" + key,
      name,
      kind: "gui",
      path: program,
      running: false,
      sources: [...new Set(hits.map((h) => h.where))],
      evidence: hits.slice(0, 4).map((h) => ({ source: h.where, detail: h.text })),
      transport: null,
      status: "candidate",
      reasonCode: "UNRECOGNIZED_CANDIDATE",
      humanReason: word !== null
        ? "This looks like an AI app (its name contains \"" + word + "\"), but Harness-Studio doesn't know how to talk to it."
        : "You added this program by path, so Harness-Studio offers it as a desktop app: it can drive its window once you switch it on.",
      fixHint: word !== null
        ? "If it is an AI coding agent, add it to app-registry.json (or use Add app by path) with its CLI or MCP details, then rescan."
        : "Switch it on under Routing > Apps; Harness-Studio will inspect its window and learn how to type into it.",
      ways: [],
    });
  }
  onProgress({ step: "Done", done: total, total });
  for (const r of results) Object.assign(r, connectabilityOf(r));
  // An app with no registry data for a window: the install folder (read-only) says why, instead of one generic sentence.
  if (options.explain !== false) await Promise.all(results.map((r) => explainUnconnectable(r, options.env)));
  return results.sort((a, b) => statusRank(a) - statusRank(b) || a.name.localeCompare(b.name));
}

/**
 * The connectability of a scanned app, from facts the scan already holds. Nothing is run. An app is UNCONNECTABLE only when every
 * way in was ruled out: no CLI agent with a usable mode, no local server, and no window the UI-Automation transport could drive
 * (an app with no `desktop` registry data has none). A desktop-capable app is CONNECTABLE (not yet proven), never UNCONNECTABLE, until
 * the desktop manager has inspected its window (router/desktop inspect); desktop control is allowed by default.
 */
export function connectabilityOf(app: Pick<DiscoveredApp, "status" | "reasonCode" | "id" | "transport" | "handshake" | "kind">, registry: RegistryApp[] = APP_REGISTRY): { connectability: Connectability; connectabilityNote: string } {
  const reg = registry.find((r) => r.id === app.id);
  switch (app.reasonCode) {
    case "CONNECTED": return { connectability: "CONNECTED", connectabilityNote: "A test in this session reached it over " + (app.transport ?? "its transport") + "." };
    case "READY_NOT_TESTED":
    case "INSTALLED_NOT_ON_PATH": return { connectability: "CONNECTABLE", connectabilityNote: "It has a usable " + (app.transport ?? "control") + " interface (read from its own help); not yet proved by a test prompt." };
    case "NOT_LOGGED_IN":
    case "QUOTA_REACHED":
    case "MODEL_NOT_AVAILABLE":
    case "PORT_UNREACHABLE":
    case "TIMEOUT": return { connectability: "NEEDS_ATTENTION", connectabilityNote: "Its interface exists but the last test failed (" + app.reasonCode + ")." };
    case "HEADLESS_COMMAND_FAILED":
      return app.handshake === undefined
        ? { connectability: "UNCONNECTABLE", connectabilityNote: "Its own help lists no mode Harness-Studio can drive (no ACP, no one-shot prompt flags)." }
        : { connectability: "NEEDS_ATTENTION", connectabilityNote: "Its one-shot mode exists but the test prompt failed." };
    case "NOT_INSTALLED_BUT_REFERENCED": return { connectability: "UNCONNECTABLE", connectabilityNote: "Only a settings folder was found; the program itself is not installed." };
    case "UNRECOGNIZED_CANDIDATE": return { connectability: "UNKNOWN", connectabilityNote: "Looks like an AI app, but no registry entry says how to reach it." };
    case "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE":
      return reg?.desktop !== undefined
        ? { connectability: "CONNECTABLE", connectabilityNote: "No CLI, server or MCP control; its window can be driven over Electron DevTools or UI Automation (desktop control is on by default); not yet proved by a test message." }
        : { connectability: "UNCONNECTABLE", connectabilityNote: "No CLI, local server or UI-Automation entry: no control interface Harness-Studio can use" + (app.transport === "MCP-WORKER" ? " (it can only pull tasks as an MCP client, which is not control)." : " (assisted copy and paste only).") };
    default: return { connectability: app.status === "connected" ? "CONNECTED" : "UNKNOWN", connectabilityNote: "" };
  }
}

const statusRank = (a: DiscoveredApp) => ["connected", "ready", "needs attention", "not connectable", "candidate"].indexOf(a.status);

function evidenceOf(hits: Found[]): Evidence[] {
  const seen = new Set<string>();
  return hits.filter((h) => {
    const key = h.where + h.text;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8).map((h) => ({ source: h.where, detail: h.text }));
}

/** For an install folder, the program in it named most like the app. */
function programIn(dir: string, appName: string): string | null {
  let entries: string[];
  try {
    if (!fs.statSync(dir).isDirectory()) return dir;
    entries = fs.readdirSync(dir).filter((n) => /.exe$/i.test(n) && !/^uninstall|update|helper|crashpad/i.test(n));
  } catch {
    return dir;
  }
  const want = lower(appName).replace(/[^a-z0-9]/g, "");
  const named = entries.find((n) => lower(n).replace(/.exe$/, "").replace(/[^a-z0-9]/g, "") === want) ?? entries.find((n) => want.includes(lower(n).replace(/.exe$/, "").replace(/[^a-z0-9]/g, "")));
  return named !== undefined ? path.join(dir, named) : entries.length === 1 ? path.join(dir, entries[0]!) : dir;
}

function bestFile(hits: Found[]): string | null {
  const real = hits.filter((h) => !isConfigOnly(h) && h.file !== null);
  // The uninstall entry's icon is the app's main program; a helper in its folder is not.
  const exe = (h: Found) => /\.exe$/i.test(h.file!);
  return (real.find((h) => h.where === "uninstall entry" && exe(h)) ?? real.find((h) => h.where === "Start Menu" && exe(h)) ?? real.find((h) => h.where !== "running" && exe(h)) ?? real.find(exe) ?? real[0])?.file ?? null;
}

function cliWays(agent: FoundCliAgent, shake: Handshake | undefined): WayResult[] {
  const tested = shake === undefined ? "not tried" : shake.ok ? "ok" : "failed";
  return [
    { way: "CLI-ACP", result: agent.acp ? (tested === "not tried" ? "not tried" : tested) : "not available", detail: agent.acp ? "Speaks ACP" : "Its help lists no ACP mode" },
    { way: "CLI-HEADLESS", result: agent.ready ? (agent.acp ? "not tried" : tested) : "not available", detail: agent.ready ? "One-shot prompt mode found in --help" : agent.problem ?? "No one-shot mode" },
  ];
}

function fromHandshake(shake: Handshake): Pick<DiscoveredApp, "status" | "reasonCode" | "humanReason" | "fixHint"> {
  if (shake.ok) return { status: "connected", reasonCode: "CONNECTED", humanReason: "Answered a test prompt " + Math.round(shake.ms / 1000) + "s after it was sent" + (shake.model !== null ? ", on " + shake.model : "") + ".", fixHint: "" };
  const e = shake.error ?? "";
  if (/not logged in|log ?in|sign ?in|authenticat|unauthori/i.test(e)) return { status: "needs attention", reasonCode: "NOT_LOGGED_IN", humanReason: "It isn't signed in: " + e.slice(0, 160), fixHint: "Open a terminal, run the agent once and sign in, then press Test connection again." };
  if (/quota|rate limit|usage limit|exceeded|429/i.test(e)) return { status: "needs attention", reasonCode: "QUOTA_REACHED", humanReason: "Its account has no quota left: " + e.slice(0, 160), fixHint: "Wait for the quota to reset, or use another model in that app." };
  if (/unrecognized_model|unknown model|model not found|invalid model|model .* (?:isn't|is not) (?:available|supported)/i.test(e)) {
    const model = /"model"\s*:\s*"([^"]+)"/.exec(e)?.[1];
    return { status: "needs attention", reasonCode: "MODEL_NOT_AVAILABLE", humanReason: "It is set to a model it won't run" + (model !== undefined ? ": " + model : "") + ".", fixHint: "Open the agent in a terminal and pick one of its own models (for Claude Code: /model), or remove the setting that changed its model, then press Test connection again." };
  }
  if (/timed out|timeout/i.test(e)) return { status: "needs attention", reasonCode: "TIMEOUT", humanReason: "It didn't answer in time.", fixHint: "Try again; if it keeps happening, run it once in a terminal to see what it is waiting for." };
  return { status: "needs attention", reasonCode: "HEADLESS_COMMAND_FAILED", humanReason: "The test prompt failed: " + e.slice(0, 200), fixHint: "Run the agent once in a terminal to see the full error." };
}

function diagnoseCli(agent: FoundCliAgent, shake: Handshake | undefined, base?: Partial<DiscoveredApp>): DiscoveredApp {
  const ways = cliWays(agent, shake);
  const transport: Transport = agent.acp ? "CLI-ACP" : "CLI-HEADLESS";
  const offPath = agent.offPath === true;
  let verdict: Pick<DiscoveredApp, "status" | "reasonCode" | "humanReason" | "fixHint">;
  if (shake !== undefined) verdict = fromHandshake(shake);
  else if (!agent.ready) verdict = { status: "needs attention", reasonCode: "HEADLESS_COMMAND_FAILED", humanReason: agent.problem ?? "Its help doesn't list the flags Harness-Studio needs.", fixHint: "Update it to a newer version, then rescan." };
  else if (offPath) verdict = { status: "ready", reasonCode: "INSTALLED_NOT_ON_PATH", humanReason: "Found at " + agent.path + ", which isn't on PATH. Harness-Studio runs it from there.", fixHint: "Optional: add " + path.dirname(agent.path) + " to PATH so terminals find it too. Press Test connection to prove it answers." };
  else verdict = { status: "ready", reasonCode: "READY_NOT_TESTED", humanReason: "Installed, and its help lists the " + (agent.acp ? "ACP" : "one-shot") + " mode. Not tested in this session yet.", fixHint: "Press Test connection: it sends a one-line prompt using the agent's own login." };
  return {
    id: agent.id,
    name: agent.name,
    kind: "cli",
    path: agent.path,
    running: false,
    sources: [offPath ? "install folder" : "PATH"],
    evidence: [{ source: offPath ? "install folder" : "PATH", detail: agent.path }],
    transport,
    ways,
    cli: { id: agent.id, path: agent.path, offPath },
    ...(shake !== undefined ? { handshake: shake } : {}),
    ...base,
    ...verdict,
  };
}

/** Everything found under one known app, as that app and any other program that only shares its name. */
export function appsFrom(app: RegistryApp, hits: Found[], agents: FoundCliAgent[] = [], handshakes?: Map<string, Handshake>): DiscoveredApp[] {
  const programs = app.kind === "gui" && app.desktop !== undefined ? programsOf(app, hits) : [];
  const others = programs.slice(1);
  const belongs = (h: Found, i: Install<Found>): boolean => i.members.includes(h) || (h.file !== null && isProgramOf(h.file, i.file) && /[\\/]/.test(h.file)) || (h.file !== null && packageOf(h.file) !== null && packageOf(h.file) === packageOf(i.file));
  const results = [diagnose(app, others.length === 0 ? hits : hits.filter((h) => !others.some((o) => belongs(h, o))), agents, handshakes)];
  // Another program that only shares the name is an app of its own, never folded into the known one.
  const taken = new Set<string>();
  for (const o of others) {
    const own = hits.filter((h) => belongs(h, o));
    // The very same name too (two Store packages): its package tells them apart.
    const twin = programs.some((p) => p !== o && plainName(p.name) === plainName(o.name));
    const name = twin ? o.name + " (" + (packageOf(o.file) ?? path.win32.basename(path.win32.dirname(o.file))) + ")" : o.name;
    const id = "candidate:" + lower(name);
    if (taken.has(id)) continue;
    taken.add(id);
    results.push({
      id, name, kind: "gui", path: o.file, running: own.some((h) => h.running === true), alike: app.id,
      sources: [...new Set(own.map((h) => h.where))], evidence: evidenceOf(own), transport: null, status: "candidate", reasonCode: "UNRECOGNIZED_CANDIDATE",
      humanReason: "Its name is like " + app.name + "'s, but it is a different program, so it is listed and used on its own.",
      fixHint: "Switch it on under Routing > Apps; Harness-Studio will inspect its window and learn how to type into it.", ways: [],
    });
  }
  return results;
}

/** The name the user sees in the Start Menu when a Store app goes by another one than the registry's (the Codex app became "ChatGPT"). */
function installedName(app: RegistryApp, hits: Found[]): string {
  const store = app.kind === "gui" ? hits.find((h) => h.where === "Microsoft Store") : undefined;
  if (store === undefined) return app.name;
  const shown = plainName(titleOf(store));
  return shown === "" || (" " + plainName(app.name) + " ").includes(" " + shown + " ") ? app.name : titleOf(store);
}

function diagnose(app: RegistryApp, hits: Found[], agents: FoundCliAgent[], handshakes?: Map<string, Handshake>): DiscoveredApp {
  // A window app has to have a program: a folder of its name alone (another tool's cache) is not an install.
  const installed = hits.some((h) => !isConfigOnly(h) && !(app.kind === "gui" && isEmptyShell(h)));
  const file = bestFile(hits);
  const base = {

    id: app.id,
    name: installedName(app, hits),
    kind: app.kind,
    path: file === null ? null : programIn(file, app.name),
    running: hits.some((h) => h.running === true),
    sources: [...new Set(hits.map((h) => h.where))],
    evidence: evidenceOf(hits),
  };
  const agent = app.cli === undefined ? undefined : agents.find((a) => a.id === app.cli);
  const cliNote = agent !== undefined ? " Its command-line agent, " + agent.name + ", is listed separately and can take prompts with the same login." : "";
  if (!installed) {
    return { ...base, transport: null, ways: [], status: "not connectable", reasonCode: "NOT_INSTALLED_BUT_REFERENCED", humanReason: "Its settings folder exists, but the app itself wasn't found.", fixHint: "Reinstall it, or use Add app by path if it lives somewhere unusual." };
  }
  if (app.localHttp !== undefined) {
    const shake = handshakes?.get(app.id);
    const ways: WayResult[] = [{ way: "LOCAL-HTTP", result: shake === undefined ? "not tried" : shake.ok ? "ok" : "failed", detail: app.localHttp.url }];
    if (shake?.ok === true) return { ...base, transport: "LOCAL-HTTP", ways, handshake: shake, status: "connected", reasonCode: "CONNECTED", humanReason: "Its local server answered at " + app.localHttp.url + ".", fixHint: "" };
    if (shake !== undefined) return { ...base, transport: "LOCAL-HTTP", ways, handshake: shake, status: "needs attention", reasonCode: "PORT_UNREACHABLE", humanReason: "Nothing answered at " + app.localHttp.url + ".", fixHint: app.localHttp.start };
    return { ...base, transport: "LOCAL-HTTP", ways, status: "ready", reasonCode: "READY_NOT_TESTED", humanReason: "Installed. Its local server is at " + app.localHttp.url + " when running.", fixHint: "Press Test connection to check it is running." };
  }
  const ways: WayResult[] = [
    { way: "CLI-HEADLESS", result: "not available", detail: "No command-line agent found for it" },
    { way: "MCP-WORKER", result: app.mcpApp !== undefined ? "not tried" : "not available", detail: app.mcpApp !== undefined ? "It can call Harness-Studio over MCP and pull tasks" : "No MCP settings known for it" },
    { way: "ASSISTED", result: "not tried", detail: "Copy a task into it and paste the answer back" },
  ];
  if (app.desktop !== undefined) ways.splice(2, 0, { way: "DESKTOP", result: "not tried", detail: "Chat with it through its window (UI Automation): allow it in Routing > Apps, then Connect" });
  if (app.mcpApp !== undefined) {
    return { ...base, transport: "MCP-WORKER", ways, status: "not connectable", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", humanReason: "A desktop app with no prompt interface. It can work for Harness-Studio by calling its MCP server, using the app's own model." + cliNote, fixHint: "Use Connect all (MCP) below, restart " + app.name + ", and tell it to pull tasks from Harness-Studio." };
  }
  return { ...base, transport: "ASSISTED", ways, status: "not connectable", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", humanReason: (agent !== undefined ? "The desktop app itself has no prompt interface." : "A desktop app with no command line, local server or MCP settings that Harness-Studio could find" + (app.verified !== undefined ? " (checked: " + app.verified + ")" : "") + ".") + cliNote, fixHint: "Only assisted use works: copy a task into " + app.name + " and paste its answer back." };
}

/** Proves a local runtime's server is up. */
export async function testLocalHttp(appId: string): Promise<Handshake> {
  const app = APP_REGISTRY.find((a) => a.id === appId);
  const started = Date.now();
  if (app?.localHttp === undefined) return { ok: false, at: Date.now(), ms: 0, pid: null, model: null, excerpt: "", error: "No local server known" };
  try {
    const res = await fetch(app.localHttp.url, { signal: AbortSignal.timeout(5_000) });
    const body = (await res.text()).slice(0, 300);
    return { ok: res.ok, at: Date.now(), ms: Date.now() - started, pid: null, model: null, excerpt: body, ...(res.ok ? {} : { error: "HTTP " + res.status }) };
  } catch (e) {
    return { ok: false, at: Date.now(), ms: Date.now() - started, pid: null, model: null, excerpt: "", error: (e as Error).message };
  }
}

/**
 * Where a real bridge to a desktop app would plug in. A bridge registered here is listed as
 * connected; none is registered by default.
 */
export interface DesktopBridge {
  appId: string;
  send(prompt: string, context: string, signal: AbortSignal): Promise<string>;
  ready(): Promise<boolean>;
}

const bridges = new Map<string, DesktopBridge>();

export function registerDesktopBridge(bridge: DesktopBridge): void {
  bridges.set(bridge.appId, bridge);
}

export function desktopBridge(appId: string): DesktopBridge | undefined {
  return bridges.get(appId);
}

/**
 * For a GUI-only app that is UNCONNECTABLE only because the registry has no window data for it: the generic desktop probes read its
 * install folder (nothing is started, focused or typed) and the plan says what it is and what it would take. The status does not
 * change: an app is CONNECTABLE only when the desktop manager has data for it, but the reason becomes specific and honest.
 */
export async function explainUnconnectable(app: DiscoveredApp, env: NodeJS.ProcessEnv | undefined = process.env): Promise<void> {
  if (app.connectability !== "UNCONNECTABLE" || app.reasonCode !== "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE" || app.path === null || !/\.exe$/i.test(app.path)) return;
  try {
    const { planForApp, honestReason } = await import("./router/desktop/connector-bridge.js");
    const { plan, evidence, files } = await planForApp({ exePath: app.path }, { timeoutMs: 1500 });
    // Distinct reasons for the common cases that cannot be driven (remote/VM viewer, DRM, game engine, Java without the Access Bridge, Flutter without semantics).
    const { classifyUnconnectable } = await import("./router/desktop/unconnectable.js");
    const { existsSync } = await import("node:fs");
    const bridgeDll = path.join(env?.["SystemRoot"] ?? "C:\Windows", "System32", "WindowsAccessBridge-64.dll");
    const finding = classifyUnconnectable({ exePath: app.path, frameworks: evidence.frameworks, files, ...(existsSync(bridgeDll) ? {} : { javaAccessBridge: false }) });
    if (finding.code !== "none") {
      app.connectabilityNote = "Not driven: " + finding.reason;
      return;
    }
    const ways = plan.ways.filter((w) => w.mechanism !== "clipboard-sendinput" && w.mechanism !== "ocr-vision" && w.mechanism !== "human-like");
    const found = ways.length > 0 ? "Its install folder shows a way: " + ways.map((w) => w.mechanism).join(" > ") + " (" + (ways[0]?.explain[0] ?? ways[0]?.label ?? "") + "). It has no desktop entry in app-registry.json, so Harness-Studio does not drive it yet; add one to use that way." : honestReason(plan);
    app.connectabilityNote = found;
  } catch {
    /* the generic sentence stays */
  }
}
