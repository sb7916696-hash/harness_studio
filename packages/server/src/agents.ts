/**
 * Coding agents Harness-Studio can hand work to without an API key.
 *
 * CLI agents (Claude Code, Codex, Gemini CLI and others) have a documented non-interactive
 * mode: given a task, they do it in a folder and print the result. The scan finds each one
 * on PATH and only counts it as ready if its `--help` lists the flags used here, so a
 * version without them is never run with guessed arguments.
 *
 * MCP apps (Claude Desktop, Cursor, Windsurf, VS Code, Antigravity, LM Studio) can't be
 * given a task from outside, but they can call Harness-Studio as an MCP server and pull tasks; this
 * is where each keeps its MCP settings, so Harness-Studio can add itself to all of them at once.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { killTree } from "@harness-studio/harness";
import { ADAPTER_FOR, localAcpAgents } from "./router/acp-registry.js";
import { looksLike, loadCatalog } from "./router/cli-catalog.js";
import { assertFreshSession } from "./router/run-sandbox.js";
import { assertNoDangerousFlag } from "./router/transports.js";
import { filteredEnv } from "./connectors/agent-env.js";
import { cmdJoin } from "./connectors/cmd-args.js";
import { NO_BROWSER, withNoOpen } from "./quiet-processes.js";

const run = promisify(execFile);

/** Thrown by an agent's `args()` when the access level can't be given without also allowing shell commands (security plan F7): the router picks another way. */
export class AccessNotRestrictable extends Error {
  constructor(agent: string, access: string) {
    super("Cannot restrict " + agent + " to '" + access + "' access (its flags would also allow shell commands); not run.");
    this.name = "AccessNotRestrictable";
  }
}

/** How much an agent may do, from the Harness-Studio session's own mode. */
export type AgentAccess = "read" | "edit" | "full";

export interface CliAgentDef {
  id: string;
  name: string;
  /** Executable names to look for on PATH, best first. */
  commands: string[];
  /** Arguments that print the help for the non-interactive mode. */
  helpArgs: string[];
  /** Each must appear in that help, or the agent isn't used. */
  requires: string[];
  /** The command line for one task. `prompt` is plain text without quotes or shell characters. */
  args(prompt: string, access: AgentAccess, help: string): string[];
  /** How to start it as an ACP server, when it has one: a live session instead of one command. */
  /** How it exposes itself as an MCP server (`codex mcp-server`), from its docs (cli-catalog.json). */
  mcpServer?: string[];
  /** Its catalog entry: where it comes from, for the record. */
  catalog?: { repo: string; install: string | null };
  /** `file`: a different program that serves it over ACP (an installed adapter, from the ACP registry). */
  /** `ownFolder`: its option for another settings folder. A session of Harness-Studio's gets an empty one, so the MCP servers of the user's own set-up are not started with it. */
  acp?: { args: string[]; helpArgs: string[]; requires: string[]; file?: string; ownFolder?: string; /** Older spellings of the same flag, tried in order when the help doesn't list `requires` (a version's help is the judge, never a fixed flag). */ alt?: Array<{ args: string[]; requires: string[] }> };
  /** Speaks only ACP (an adapter such as claude-code-acp): no one-shot mode. */
  acpOnly?: boolean;
  /** Where its installer puts it when that isn't on PATH, relative to the home folder. */
  homePaths?: string[];
  /** Lists the models its login gives access to, one per line as "id<TAB>label". */
  modelsArgs?: string[];
  /** How to pick a model for one run. */
  modelArgs?: (model: string) => string[];
  /** How to tell it which folder to work in, when it doesn't just use the one it starts in. */
  dirArgs?: (cwd: string) => string[];
}

const has = (help: string, flag: string) => help.includes(flag);

/** No flag restricts this agent to editing: read gets no extra flag, edit is refused (F7), full is the caller's explicit, consented choice. */
function onlyRead(agent: string, access: AgentAccess): string[] {
  if (access === "edit") throw new AccessNotRestrictable(agent, access);
  return [];
}

export const CLI_AGENTS: CliAgentDef[] = [
  // ACP adapters for agents that don't speak it themselves. Used only if already installed.
  {
    id: "claude-code-acp",
    name: "Claude Code (ACP)",
    commands: ["claude-code-acp"],
    helpArgs: ["--version"],
    requires: [],
    args: () => [],
    acp: { args: [], helpArgs: ["--version"], requires: [] },
    acpOnly: true,
  },
  {
    id: "codex-acp",
    name: "Codex (ACP)",
    commands: ["codex-acp"],
    helpArgs: ["--version"],
    requires: [],
    args: () => [],
    acp: { args: [], helpArgs: ["--version"], requires: [] },
    acpOnly: true,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    commands: ["claude"],
    helpArgs: ["--help"],
    requires: ["--print", "--permission-mode"],
    modelArgs: (model) => ["--model", model],
    args: (prompt, access) => ["-p", prompt, "--output-format", "text", "--permission-mode", access === "full" ? "bypassPermissions" : access === "read" ? "plan" : "acceptEdits"],
  },
  {
    id: "codex",
    name: "Codex CLI",
    commands: ["codex"],
    helpArgs: ["exec", "--help"],
    requires: ["--skip-git-repo-check", "--sandbox"],
    modelArgs: (model) => ["-m", model],
    args: (prompt, access) => ["exec", "--skip-git-repo-check", "--sandbox", access === "read" ? "read-only" : "workspace-write", prompt],
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    commands: ["gemini"],
    helpArgs: ["--help"],
    requires: ["--prompt"],
    // `--acp` is the current flag; `--experimental-acp` is "deprecated, use --acp instead" in 0.67 and older versions have only it.
    acp: { args: ["--acp"], helpArgs: ["--help"], requires: ["--acp"], alt: [{ args: ["--experimental-acp"], requires: ["--experimental-acp"] }] },
    args: (prompt, access, help) => [
      "-p", prompt,
      ...(has(help, "--approval-mode") ? ["--approval-mode", access === "full" ? "yolo" : access === "read" ? "default" : "auto_edit"] : access === "full" && has(help, "--yolo") ? ["--yolo"] : onlyRead("Gemini/Qwen CLI", access)),
    ],
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    commands: ["qwen"],
    helpArgs: ["--help"],
    requires: ["--prompt"],
    // Qwen Code 0.x lists only `--acp` (a run with `--experimental-acp` never answered `initialize`); older versions had `--experimental-acp`.
    acp: { args: ["--acp"], helpArgs: ["--help"], requires: ["--acp"], alt: [{ args: ["--experimental-acp"], requires: ["--experimental-acp"] }] },
    args: (prompt, access, help) => [
      "-p", prompt,
      ...(has(help, "--approval-mode") ? ["--approval-mode", access === "full" ? "yolo" : access === "read" ? "default" : "auto_edit"] : access === "full" && has(help, "--yolo") ? ["--yolo"] : onlyRead("Gemini/Qwen CLI", access)),
    ],
  },
  {
    id: "cursor-agent",
    name: "Cursor Agent",
    commands: ["cursor-agent"],
    helpArgs: ["--help"],
    requires: ["--print"],
    args: (prompt, access, help) => ["-p", prompt, ...(has(help, "--output-format") ? ["--output-format", "text"] : []), ...(access === "full" && has(help, "--force") ? ["--force"] : onlyRead("Cursor Agent", access))],
  },
  {
    id: "copilot-cli",
    name: "GitHub Copilot CLI",
    commands: ["copilot"],
    helpArgs: ["--help"],
    requires: ["--prompt"],
    args: (prompt, access, help) => ["-p", prompt, ...(access === "full" && has(help, "--allow-all-tools") ? ["--allow-all-tools"] : access === "edit" ? (has(help, "--allow-tool") ? ["--allow-tool", "write"] : onlyRead("GitHub Copilot CLI", access)) : [])],
  },
  {
    id: "aider",
    name: "Aider",
    commands: ["aider"],
    helpArgs: ["--help"],
    requires: ["--message", "--yes-always"],
    // --yes-always also accepts "run this shell command?": never at read; at edit only with its own switch that stops it suggesting shell commands (F7).
    args: (prompt, access, help) => {
      if (access === "edit" && !has(help, "--no-suggest-shell-commands")) throw new AccessNotRestrictable("Aider", access);
      return [
        "--message", prompt,
        ...(access === "read" ? [] : ["--yes-always"]),
        ...(has(help, "--no-auto-commits") ? ["--no-auto-commits"] : []),
        ...(access !== "full" && has(help, "--no-suggest-shell-commands") ? ["--no-suggest-shell-commands"] : []),
        ...(access === "read" && has(help, "--dry-run") ? ["--dry-run"] : []),
        ...(has(help, "--no-fancy-input") ? ["--no-fancy-input"] : []),
        ...(has(help, "--no-pretty") ? ["--no-pretty"] : []),
        ...(has(help, "--no-show-release-notes") ? ["--no-show-release-notes"] : []),
        ...(has(help, "--no-show-model-warnings") ? ["--no-show-model-warnings"] : []),
        ...(has(help, "--no-detect-urls") ? ["--no-detect-urls"] : []),
        ...(has(help, "--no-gitignore") ? ["--no-gitignore"] : []),
        ...(has(help, "--no-git") ? ["--no-git"] : []),
        ...(has(help, "--no-browser") ? ["--no-browser"] : []),
        ...(has(help, "--no-check-update") ? ["--no-check-update"] : []),
        ...(has(help, "--no-analytics") ? ["--no-analytics"] : []),
      ];
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    commands: ["opencode"],
    helpArgs: ["run", "--help"],
    requires: ["--dir"],
    modelArgs: (model) => ["-m", model],
    // `opencode run` picks its own project folder otherwise, and can't find the task file.
    dirArgs: (cwd) => ["--dir", cwd],
    acp: { args: ["acp"], helpArgs: ["acp", "--help"], requires: ["ACP"] },
    args: (prompt, access, help) => ["run", ...(access === "full" && has(help, "--auto") ? ["--auto"] : onlyRead("OpenCode", access)), prompt],
  },
  {
    id: "goose",
    name: "Goose",
    commands: ["goose"],
    helpArgs: ["run", "--help"],
    requires: ["--text"],
    acp: { args: ["acp"], helpArgs: ["acp", "--help"], requires: ["ACP"] },
    args: (prompt) => ["run", "--text", prompt],
  },
  {
    id: "amp",
    name: "Amp",
    commands: ["amp"],
    helpArgs: ["--help"],
    requires: ["--execute"],
    args: (prompt, access, help) => ["--execute", prompt, ...(access === "full" && has(help, "--dangerously-allow-all") ? ["--dangerously-allow-all"] : [])],
  },
  {
    id: "droid",
    name: "Factory Droid",
    commands: ["droid"],
    helpArgs: ["exec", "--help"],
    requires: ["--auto"],
    // Factory's levels: low = file edits only, medium adds shell commands with side effects, high adds the rest. Edit is low; read has no --auto (read-only).
    args: (prompt, access) => ["exec", ...(access === "read" ? [] : ["--auto", access === "full" ? "high" : "low"]), prompt],
  },
  {
    // Antigravity's command-line agent. Its installer puts it in ~/.gemini/bin, not on PATH.
    id: "antigravity-cli",
    name: "Antigravity CLI (agy)",
    commands: ["agy"],
    homePaths: [".gemini/bin/agy.exe", ".gemini/bin/agy"],
    helpArgs: ["--help"],
    requires: ["--print", "--model", "--mode"],
    modelsArgs: ["models"],
    modelArgs: (model) => ["--model", model],
    args: (prompt, access) => ["-p", prompt, "--output-format", "text", "--mode", access === "read" ? "plan" : access === "full" ? "auto" : "accept-edits", ...(access === "full" ? ["--dangerously-skip-permissions"] : [])],
    // `agy acp --help`: "Start the Agent Client Protocol (ACP) stdio server". One live session per
    // chat instead of a fresh agy per step (router/acp-brain.ts).
    // With the user's own folder one session started 51 programs (16 MCP servers, each with its cmd, npx and node) and with an empty
    // one, 1 (measured 2026-12-23). The sign-in is not kept in that folder, so it still holds.
    acp: { args: ["acp"], helpArgs: ["acp", "--help"], requires: ["Agent Client Protocol"], ownFolder: "--gemini-dir" },
  },
  {
    // Freebuff 0.2.36 is interactive only: its --help lists login, doctor, --continue and --cwd,
    // and no one-shot mode. It is listed so the scan says so; it becomes usable as soon as a
    // version's help shows a print mode.
    id: "freebuff",
    name: "Freebuff",
    commands: ["freebuff"],
    helpArgs: ["--help"],
    requires: ["--print"],
    args: (prompt) => ["--print", prompt],
  },
  {
    id: "crush",
    name: "Crush",
    commands: ["crush"],
    helpArgs: ["run", "--help"],
    requires: ["run"],
    args: (prompt) => ["run", prompt],
  },
];

export interface FoundCliAgent {
  id: string;
  name: string;
  path: string;
  /** Found in its install folder rather than on PATH. */
  offPath?: boolean;
  /** It can run as a live ACP session. */
  acp: boolean;
  /** Its help text lists the flags Harness-Studio needs. */
  ready: boolean;
  /** Why not, when it isn't. */
  problem?: string;
}

/**
 * Every program on PATH, read once (per PATH value) instead of one `where.exe` per name: Harness-Studio now
 * looks up ~170 names (its catalog and the ACP registry), and a process each took most of a minute.
 * Same order as Windows: the first PATH folder that has the name wins, and in a folder, PATHEXT's
 * order (.COM, .EXE, .BAT, .CMD); a name with no executable extension is skipped on Windows.
 */
let pathIndex: { key: string; map: Map<string, string> } | null = null;
function indexPath(): Map<string, string> {
  const pathVar = process.env.PATH ?? process.env.Path ?? "";
  if (pathIndex?.key === pathVar) return pathIndex.map;
  const win = process.platform === "win32";
  const exts = win ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean) : [];
  const map = new Map<string, string>();
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const best = new Map<string, { file: string; rank: number }>();
    for (const entry of entries) {
      let name = entry;
      let rank = 0;
      if (win) {
        const ext = path.extname(entry).toLowerCase();
        rank = exts.indexOf(ext);
        if (rank < 0) continue;
        name = entry.slice(0, -ext.length).toLowerCase();
      }
      const prev = best.get(name);
      if (prev === undefined || rank < prev.rank) best.set(name, { file: path.join(dir, entry), rank });
    }
    for (const [name, b] of best) if (!map.has(name)) map.set(name, b.file);
  }
  pathIndex = { key: pathVar, map };
  return map;
}

async function which(command: string): Promise<string | null> {
  if (!/[\\/.]/.test(command)) {
    const hit = indexPath().get(process.platform === "win32" ? command.toLowerCase() : command);
    return hit ?? null;
  }
  // A full path to a program (a command the user added by path): used as it is. `where.exe` takes patterns, not full paths.
  if (path.isAbsolute(command)) {
    try {
      if (fs.statSync(command).isFile()) return command;
    } catch { /* not a file: looked up below */ }
  }
  try {
    const { stdout } = await run(process.platform === "win32" ? "where.exe" : "which", [command], { encoding: "utf-8", timeout: 5_000, windowsHide: true });
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // On Windows npm puts a POSIX script and a .cmd side by side: the .cmd is the one to run.
    return lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0] ?? null;
  } catch {
    return null;
  }
}

const isShim = (file: string) => /\.(cmd|bat)$/i.test(file);

/** The help text read for an agent at the scan ("" when none yet). */
export const cachedHelp = (agentId: string): string => helpCache.get(agentId) ?? "";

/**
 * An agent's help text, read once per program version: kept on disk keyed by the file, its size
 * and its modified time, so Harness-Studio's start doesn't run every agent's --help again (that took 38 s
 * for ten agents, one after another, on 2026-11-09). An updated agent changes its file, so its help
 * is read again.
 */
const HELP_CACHE_FILE = path.join(os.homedir(), ".harness", "agent-help-cache.json");
let helpDisk: Record<string, string> | null = null;

function helpKey(file: string, args: string[]): string | null {
  try {
    const st = fs.statSync(file);
    return [file, st.size, Math.round(st.mtimeMs), args.join(" ")].join("|");
  } catch {
    return null;
  }
}

/** The no-browser guard on a filtered environment: BROWSER plus the Node preload (quiet-processes.ts). */
function withNoBrowser(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  env.BROWSER = NO_BROWSER;
  const nodeOptions = withNoOpen(env["NODE_OPTIONS"]);
  if (nodeOptions !== undefined) env["NODE_OPTIONS"] = nodeOptions;
  return env;
}

/** Programs that gave no help even the second time: not asked twice again while the harness runs. */
const tooSlow = new Set<string>();
let secondTries: Promise<unknown> = Promise.resolve();

/**
 * A program's help, asked a second time when it ran out of time without a word: on a busy or slow computer many are started at once, and
 * one that merely was late must not be taken for one that isn't there. The second tries go one after another, with more time.
 */
export async function askForHelp(key: string, ask: (timeoutMs: number) => Promise<{ text: string; late: boolean }>): Promise<string> {
  const first = await ask(15_000);
  if (!first.late || first.text.trim() !== "" || tooSlow.has(key)) return first.text;
  const again = secondTries.then(() => ask(30_000));
  secondTries = again.catch(() => undefined);
  const second = await again;
  if (second.late && second.text.trim() === "") tooSlow.add(key);
  return second.text;
}

async function helpOf(file: string, args: string[]): Promise<string> {
  const key = process.env.VITEST === undefined ? helpKey(file, args) : null;
  if (key !== null) {
    helpDisk ??= (() => {
      try {
        return JSON.parse(fs.readFileSync(HELP_CACHE_FILE, "utf8")) as Record<string, string>;
      } catch {
        return {};
      }
    })();
    const cached = helpDisk[key];
    if (cached !== undefined) return cached;
  }
  // Reading help needs no keys: the base variables plus the program's own vendor's (security plan F10).
  // The browser guard goes on too: a probe must never open a page, even for an agent whose help screen
  // shows a first-run menu (filteredEnv keeps only the base set, so BROWSER/NODE_OPTIONS must be re-added).
  const env = withNoBrowser(filteredEnv(process.env, file));
  const text = await askForHelp(file, async (timeout) => {
    try {
      const { stdout, stderr } = isShim(file)
        ? await run(cmdJoin(file, args), { encoding: "utf-8", timeout, windowsHide: true, env, shell: process.env.ComSpec ?? "cmd.exe" } as never)
        : await run(file, args, { encoding: "utf-8", timeout, windowsHide: true, env });
      return { text: String(stdout) + String(stderr), late: false };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; killed?: boolean };
      return { text: String(err.stdout ?? "") + String(err.stderr ?? ""), late: err.killed === true };
    }
  });
  if (key !== null && helpDisk !== null && text.trim() !== "") {
    helpDisk[key] = text.slice(0, 60_000);
    try {
      fs.mkdirSync(path.dirname(HELP_CACHE_FILE), { recursive: true });
      fs.writeFileSync(HELP_CACHE_FILE, JSON.stringify(helpDisk));
    } catch { /* a cache */ }
  }
  return text;
}

const helpCache = new Map<string, string>();

/** The agent's file in its usual install folder, when it isn't on PATH. */
export function homeFile(def: CliAgentDef, home = os.homedir()): string | null {
  for (const rel of def.homePaths ?? []) {
    const full = path.join(home, ...rel.split("/"));
    const windowsExe = /.(exe|cmd)$/i.test(full);
    if ((process.platform === "win32") === windowsExe && fs.existsSync(full)) return full;
  }
  return null;
}

/**
 * What an npm `.cmd` wrapper really starts: `node <its script>` or the program it points at. Run
 * that way there is no cmd in between, so a prompt with quotes or newlines can go on the command
 * line as it is. Null when the file isn't such a wrapper.
 */
export function unwrapShim(file: string): { command: string; prefix: string[] } | null {
  if (!/\.(cmd|bat)$/i.test(file)) return null;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // The program it starts is the last path in it; an earlier `IF EXIST "%dp0%\node.exe"` is
  // only its check for a node next to it.
  // A target with no extension is a script run by node (Cline's shim starts `node_modules\cline\bin\cline`).
  const target = [...text.matchAll(/"%~?dp0%?\\([^"%]+?)"/gi)].filter((m) => !/^node\.exe$/i.test(m[1]!) && /^(?:\.(?:js|mjs|cjs|exe)|)$/i.test(path.extname(m[1]!))).at(-1);
  if (target === undefined) return null;
  const resolved = path.join(path.dirname(file), target[1]!);
  if (!fs.existsSync(resolved)) return null;
  if (path.extname(resolved).toLowerCase() === ".exe") return { command: resolved, prefix: [] };
  const localNode = path.join(path.dirname(file), "node.exe");
  return { command: fs.existsSync(localNode) ? localNode : process.execPath, prefix: [resolved] };
}

/** Where to run an agent from: PATH first, then its install folder. */
export async function agentFile(def: CliAgentDef): Promise<string | null> {
  for (const command of def.commands) {
    const file = await which(command);
    if (file !== null) return file;
  }
  return homeFile(def);
}

/** Names that suggest an AI coding agent. Local model runtimes (ollama, lmstudio) are left out: they aren't agents. */
// Names of coding-agent programs, from the ACP registry and the CLI docs researched on 2026-11-09.
const AGENT_NAMES = /^(?:claude|codex|gemini|opencode|qwen|kimi|kimchi|kilo|kilocode|cline|roo|aider|goose|amp|droid|crush|cursor-agent|copilot|codebuff|freebuff|plandex|openhands|devin|warp|kiro|trae|continue|cn|grok|deepseek|mistral|vibe|auggie|augment|junie|letta|forge|qoder|qodercli|codebuddy|iflow|bob|dimcode|dirac|harn|stakpak|vtcode|poolside|pool|crow|autohand|minion|nova|fast-agent|deepagents|sigit|cortex|mercury|octomind|raven|raxol|zen|agent|ai)(?:[-_]?(?:cli|code|agent|ai|acp))?$/i;

/** What a CLI's --help says it can do, for an agent the table doesn't know yet. */
export function defFromHelp(command: string, help: string): CliAgentDef | null {
  const has = (re: RegExp) => re.test(help);
  // Every ACP form the agents in the ACP registry and their docs use (researched 2026-11-09):
  // `--acp` (Gemini, Copilot, Qwen, Cline, Auggie), `acp` (OpenCode, goose, Kiro, Kimi, Cursor),
  // `--experimental-acp` (older Gemini), `--acp=true` (Junie), `--mode acp` (Kimchi),
  // `serve acp` (Harn), `agent stdio` (Grok), `exec --output-format acp-daemon` (Droid).
  const acpArgs = has(/--experimental-acp\b/) ? ["--experimental-acp"]
    : has(/(?:^|\s)--acp\b/) ? ["--acp"]
    : has(/^\s+acp\b/m) ? ["acp"]
    : has(/--mode\b[^\n]*\bacp\b/) ? ["--mode", "acp"]
    : has(/acp-daemon/) ? ["exec", "--output-format", "acp-daemon"]
    : has(/^\s+agent\b[^\n]*\bstdio\b/m) ? ["agent", "stdio"]
    : null;
  // Every one-shot form: `-p/--print` (Claude Code, Gemini, Qwen, Copilot, Cursor, agy, Kimi),
  // `--prompt`, `exec` (Codex, Droid), `run` (OpenCode, goose, Crush), `--message` (Aider),
  // `-x/--execute` (Amp), `chat --no-interactive` (Kiro).
  const once = has(/(?:^|[\s,])--print\b/) ? (p: string) => ["--print", p]
    : has(/(?:^|[\s,])--prompt\b/) ? (p: string) => ["--prompt", p]
    : has(/^\s+exec\b/m) ? (p: string) => ["exec", p]
    : has(/^\s+run\b/m) ? (p: string) => ["run", p]
    : has(/(?:^|[\s,])--message\b/) ? (p: string) => ["--message", p]
    : has(/(?:^|[\s,])--execute\b/) ? (p: string) => ["--execute", p]
    : has(/--no-interactive\b/) && has(/^\s+chat\b/m) ? (p: string) => ["chat", "--no-interactive", p]
    : null;
  if (acpArgs === null && once === null) return null;
  const model = has(/(?:^|[\s,])--model\b/) ? (m: string) => ["--model", m] : has(/(?:^|\s)-m[,\s]/) ? (m: string) => ["-m", m] : undefined;
  return {
    id: "auto-" + command.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name: command.charAt(0).toUpperCase() + command.slice(1),
    commands: [command],
    helpArgs: ["--help"],
    requires: [],
    args: once ?? (() => []),
    ...(acpArgs !== null ? { acp: { args: acpArgs, helpArgs: ["--help"], requires: [] } } : {}),
    ...(once === null ? { acpOnly: true } : {}),
    ...(model !== undefined ? { modelArgs: model } : {}),
  };
}

let autoDone: Promise<void> | null = null;
/**
 * Adds every agent-like program on PATH that the table doesn't know, from its own --help, so
 * a machine with any number of CLI agents works without code changes. Runs once per process.
 */
/** The folders under the user's own profile that installers of command lines use. */
export function commandDirs(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.APPDATA !== undefined ? path.join(env.APPDATA, "npm") : "",
    env.LOCALAPPDATA !== undefined ? path.join(env.LOCALAPPDATA, "pnpm") : "",
    env.LOCALAPPDATA !== undefined ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "",
    ...[".local/bin", ".cargo/bin", ".bun/bin", ".deno/bin", ".volta/bin", "go/bin", "scoop/shims", ".opencode/bin"].map((d) => path.join(home, ...d.split("/"))),
  ].filter((d) => d !== "");
}

/** Folders where a real install puts a program (per-user and system installers, package managers). A program elsewhere on PATH is never run to read its help. */
export function trustedInstallDirs(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [
    env.APPDATA !== undefined ? path.join(env.APPDATA, "npm") : "",
    env.LOCALAPPDATA !== undefined ? path.join(env.LOCALAPPDATA, "Programs") : "",
    env.LOCALAPPDATA !== undefined ? path.join(env.LOCALAPPDATA, "pnpm") : "",
    env.LOCALAPPDATA !== undefined ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "",
    env.ProgramFiles ?? "",
    env["ProgramFiles(x86)"] ?? "",
    env.ProgramData !== undefined ? path.join(env.ProgramData, "chocolatey", "bin") : "",
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".deno", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, "scoop", "shims"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
  return dirs.filter((d) => d !== "").map((d) => path.resolve(d).toLowerCase());
}

const underDir = (file: string, dirs: string[]): boolean => {
  const f = path.resolve(file).toLowerCase();
  return dirs.some((d) => f === d || f.startsWith(d + path.sep));
};

/** Agent-like programs on PATH that were listed but NOT run (their folder is not an install folder): the user can test them by hand. */
export const unrunPathAgents: string[] = [];

/**
 * Finds agent-like programs on a PATH value and reads each one's `--help` ONLY when it sits in an install folder (or the user opted
 * in with HARNESS_DISCOVER_ANY_PATH=1). A look-alike (`agent.exe`, `ai.exe`) planted in another PATH folder is listed, never executed
 * (security plan F10).
 */
export async function discoverFromPath(pathVar: string, opts: { trustedDirs?: string[]; allowAnyDir?: boolean; help?: (file: string) => Promise<string>; known?: Set<string> } = {}): Promise<{ defs: CliAgentDef[]; skipped: string[] }> {
  const known = opts.known ?? new Set(CLI_AGENTS.flatMap((d) => d.commands.map((c) => c.toLowerCase())));
  const trusted = opts.trustedDirs ?? trustedInstallDirs();
  const allowAny = opts.allowAnyDir ?? process.env.HARNESS_DISCOVER_ANY_PATH === "1";
  const help = opts.help ?? ((file: string) => helpOf(file, ["--help"]));
  const found = new Map<string, string>();
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const ext = path.extname(entry).toLowerCase();
      if (process.platform === "win32" && ext !== ".exe" && ext !== ".cmd") continue;
      const base = process.platform === "win32" ? entry.slice(0, -ext.length) : entry;
      // The first PATH folder with the name wins, as the shell would.
      if (AGENT_NAMES.test(base) && !known.has(base.toLowerCase()) && !found.has(base.toLowerCase())) found.set(base.toLowerCase(), path.join(dir, entry));
    }
  }
  const skipped: string[] = [];
  const defs = await Promise.all([...found].slice(0, 30).map(async ([name, file]) => {
    if (!allowAny && !underDir(file, trusted)) {
      skipped.push(name);
      return null;
    }
    return defFromHelp(name, await help(file));
  }));
  return { defs: defs.filter((d): d is CliAgentDef => d !== null), skipped };
}

export function discoverUnknownAgents(pathVar = process.env.PATH ?? process.env.Path ?? ""): Promise<void> {
  autoDone ??= (async () => {
    const { defs, skipped } = await discoverFromPath(pathVar);
    unrunPathAgents.push(...skipped);
    for (const def of defs) if (!CLI_AGENTS.some((d) => d.id === def.id)) CLI_AGENTS.push(def);
    await addCatalogAgents();
    await addRegistryAgents();
  })();
  return autoDone;
}

/**
 * Every agent in the official ACP registry that is installed here gets its ACP command from the
 * registry: a known agent without one gets it (or its installed adapter's), an unknown one is
 * added, with whatever one-shot ways its own --help shows. Nothing is downloaded.
 */
/**
 * Every agent in Harness-Studio's catalog (123 agents, cli-catalog.json) whose binary is installed: added
 * with the connection templates its own README documents, merged with what its --help shows. A
 * known agent gets the catalog's MCP-server command and repo. The help must look like that agent.
 */
async function addCatalogAgents(): Promise<void> {
  if (process.env.VITEST !== undefined) return;
  for (const c of loadCatalog()) {
    if (c.binary === null) continue;
    const known = CLI_AGENTS.find((d) => d.commands.some((x) => x.toLowerCase() === c.binary!.toLowerCase()));
    if (known !== undefined) {
      if (c.mcpServer !== undefined && known.mcpServer === undefined) known.mcpServer = c.mcpServer;
      known.catalog ??= { repo: c.repo, install: c.install };
      // Found by its --help under its command's name only: the catalog knows what it is called.
      if (known.id.startsWith("auto-")) known.name = c.name;
      continue;
    }
    const file = await which(c.binary);
    if (file === null) continue;
    const help = await helpOf(file, ["--help"]);
    if (!looksLike(c, help)) continue;
    const fromHelp = defFromHelp(c.binary, help);
    const oneshot = c.oneshot;
    CLI_AGENTS.push({
      id: "cat-" + c.id,
      name: c.name,
      commands: [c.binary],
      helpArgs: ["--help"],
      requires: [],
      // Its --help first; else the one-shot form its README documents.
      args: fromHelp !== null && fromHelp.acpOnly !== true ? fromHelp.args : oneshot !== undefined ? (prompt: string) => oneshot.map((a) => (a === "{prompt}" ? prompt : a)) : () => [],
      ...(fromHelp?.modelArgs !== undefined ? { modelArgs: fromHelp.modelArgs } : {}),
      ...(c.acp !== undefined ? { acp: { args: c.acp, helpArgs: [], requires: [] } } : fromHelp?.acp !== undefined ? { acp: fromHelp.acp } : {}),
      ...(c.mcpServer !== undefined ? { mcpServer: c.mcpServer } : {}),
      ...((fromHelp === null || fromHelp.acpOnly === true) && oneshot === undefined ? { acpOnly: true } : {}),
      catalog: { repo: c.repo, install: c.install },
    });
  }
}

async function addRegistryAgents(): Promise<void> {
  // Tests don't look at what happens to be installed on the machine running them.
  if (process.env.VITEST !== undefined) return;
  let local: Awaited<ReturnType<typeof localAcpAgents>> = [];
  try {
    local = await localAcpAgents(which);
  } catch {
    return;
  }
  for (const a of local) {
    const targetId = ADAPTER_FOR[a.registryId];
    // `vibe-acp` is the ACP door of `vibe`: one agent, not two.
    const names = [a.command.toLowerCase(), a.command.toLowerCase().replace(/-acp$/, "")];
    const known = CLI_AGENTS.find((d) => (targetId !== undefined ? d.id === targetId : d.commands.some((c) => names.includes(c.toLowerCase()))));
    const acp = { args: a.args, helpArgs: [], requires: [], file: a.file };
    if (known !== undefined) {
      if (known.acp === undefined) known.acp = acp;
      if (known.id.startsWith("auto-")) known.name = a.name;
      continue;
    }
    if (targetId !== undefined) continue; // an adapter for an agent that isn't installed
    const help = await helpOf(a.file, ["--help"]);
    const fromHelp = defFromHelp(a.command, help);
    CLI_AGENTS.push({
      id: "acp-" + a.registryId,
      name: a.name,
      commands: [a.command],
      helpArgs: ["--help"],
      requires: [],
      args: fromHelp?.args ?? (() => []),
      ...(fromHelp?.modelArgs !== undefined ? { modelArgs: fromHelp.modelArgs } : {}),
      acp,
      ...(fromHelp === null || fromHelp.acpOnly === true ? { acpOnly: true } : {}),
    });
  }
}

/** True when the flag is a word in the help (so `--acp` is not found inside `--experimental-acp`). */
export function listsFlag(help: string, flag: string): boolean {
  const at = help.indexOf(flag);
  for (let i = at; i >= 0; i = help.indexOf(flag, i + 1)) {
    const before = i === 0 ? " " : help[i - 1]!;
    const after = help[i + flag.length] ?? " ";
    if (!/[\w-]/.test(before) && !/[\w-]/.test(after)) return true;
  }
  return false;
}

/**
 * Picks the ACP command line this version's help documents: the preferred flag, else the first older
 * spelling it lists. Sets `acp.args` to it; false when none is listed.
 */
export function chooseAcpArgs(acp: NonNullable<CliAgentDef["acp"]>, help: string): boolean {
  if (acp.requires.length === 0) return true;
  if (acp.requires.every((f) => listsFlag(help, f))) return true;
  for (const alt of acp.alt ?? []) {
    if (alt.requires.every((f) => listsFlag(help, f))) {
      acp.args = alt.args;
      return true;
    }
  }
  return false;
}

export async function findCliAgents(): Promise<FoundCliAgent[]> {
  await discoverUnknownAgents();
  // Every agent at once: one slow --help no longer holds up the others.
  const results = await Promise.all(CLI_AGENTS.map(async (def): Promise<FoundCliAgent | null> => {
    let file: string | null = null;
    for (const command of def.commands) {
      file = await which(command);
      if (file !== null) break;
    }
    const offPath = file === null ? homeFile(def) : null;
    file ??= offPath;
    if (file === null) return null;
    const help = await helpOf(file, def.helpArgs);
    helpCache.set(def.id, help);
    // An ACP command from the registry needs no help check (its requires are empty).
    const acpHelp = def.acp === undefined || def.acp.requires.length === 0 ? "" : def.acp.helpArgs.join(" ") === def.helpArgs.join(" ") ? help : await helpOf(file, def.acp.helpArgs);
    const acp = def.acp !== undefined && chooseAcpArgs(def.acp, acpHelp);
    const missing = def.acpOnly === true ? [] : def.requires.filter((flag) => !help.includes(flag));
    const ready = def.acpOnly === true ? acp : missing.length === 0;
    return { id: def.id, name: def.name, path: file, acp, ready: ready || acp, ...(offPath !== null ? { offPath: true } : {}), ...(!ready && !acp ? { problem: help.trim() === "" && tooSlow.has(file) ? "It gave no answer within 30 seconds" : help.trim() === "" ? "It printed nothing when it was started, so it may not run here" : "This version's help doesn't list " + missing.join(", ") } : {}) };
  }));
  return results.filter((r): r is FoundCliAgent => r !== null);
}

/** The option for a settings folder of Harness-Studio's own, when the agent has one and this version's help still lists it. */
async function ownFolderArgs(def: CliAgentDef, file: string): Promise<string[]> {
  const flag = def.acp?.ownFolder;
  if (flag === undefined || !listsFlag(await helpOf(file, def.acp!.helpArgs), flag)) return [];
  const folder = path.join(os.homedir(), ".harness", "agent-folders", def.id);
  fs.mkdirSync(folder, { recursive: true });
  return [flag + "=" + folder];
}

/** How to start an agent as an ACP server. */
export async function acpCommand(agentId: string): Promise<{ file: string; args: string[]; shell: boolean }> {
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  if (def?.acp === undefined) throw new Error(agentId + " has no ACP mode");
  const file = def.acp.file ?? (await agentFile(def));
  if (file !== null) {
    // The help read at the scan decides between the flag spellings (Qwen: `--acp`, not `--experimental-acp`).
    const seen = helpCache.get(def.id);
    if (seen !== undefined && def.acp.helpArgs.join(" ") === def.helpArgs.join(" ")) chooseAcpArgs(def.acp, seen);
    // An npm `.cmd` shim is run as the program it starts (`node <script> ...`): no cmd.exe in between, so no
    // quoting, no shell start-up and no `spawn EINVAL` (Node refuses to start a .cmd without a shell).
    const unwrapped = unwrapShim(file);
    const args = [...def.acp.args, ...(await ownFolderArgs(def, file))];
    if (unwrapped !== null) return { file: unwrapped.command, args: [...unwrapped.prefix, ...args], shell: false };
    return { file, args, shell: isShim(file) };
  }
  throw new Error(def.name + " isn't installed or isn't on PATH.");
}

/** The environment for an agent: an allowlist plus its vendor's own variables (an unknown or auto-found agent gets the base set only). */
export function agentEnv(agentId?: string, cwd?: string): NodeJS.ProcessEnv {
  // On Windows a TERM inherited from Git Bash ("xterm-256color") makes agents that check it expect
  // a Unix terminal: Aider stopped with "Found xterm-256color, while expecting a Windows console".
  // A hidden terminal (pty-agent.ts) sets its own TERM.
  // Not the whole environment (security plan F10): the base variables any program needs plus the variables this agent's vendor
  // documents (connectors/agent-env.ts). Another vendor's provider keys, GITHUB_TOKEN, cloud keys and HARNESS_*/npm_* stay out.
  const env = withNoBrowser(filteredEnv(process.env, agentId));
  // No agent Harness-Studio runs may open the user's browser: Aider, told to answer yes to everything,
  // accepted its own "Login to OpenRouter?" offer and opened openrouter.ai on every connection
  // test. BROWSER is the standard setting (Python's webbrowser, xdg-open, many CLIs); it is set
  // to a command that succeeds and does nothing, so no real browser is tried after it.
  const lean = agentId === undefined ? null : leanConfig(agentId, cwd ?? process.cwd());
  return lean === null ? env : { ...env, ...lean };
}

/** The MCP servers an OpenCode config file lists (name and kind), read leniently (it may have comments); version 2 keeps them under "servers". */
function opencodeMcpNames(file: string): Array<[name: string, remote: boolean]> {
  try {
    const text = fs.readFileSync(file, "utf-8").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const doc = JSON.parse(text) as { mcp?: Record<string, unknown> };
    const { servers, timeout: _timeout, ...direct } = doc.mcp ?? {};
    const isEntry = (v: unknown): v is { type?: string } => typeof v === "object" && v !== null;
    const nested = isEntry(servers) && !("type" in servers) ? servers : {};
    return Object.entries<unknown>({ ...direct, ...nested }).filter((e): e is [string, { type?: string }] => isEntry(e[1])).map(([name, v]) => [name, v.type === "remote"]);
  } catch {
    return [];
  }
}

/**
 * Settings for one routed run only, through the environment, so the user's own files stay as
 * they are. OpenCode: every MCP server it would load is switched off (OPENCODE_CONFIG_CONTENT,
 * which takes precedence over the config files). With the user's MCP servers on, OpenCode sends
 * 128+ tool definitions with every request, which some models reject outright, costs tokens on
 * every call, and makes starting a session take a minute.
 */
export function leanConfig(agentId: string, cwd: string): Record<string, string> | null {
  if (agentId !== "opencode") return null;
  const mcp = opencodeMcpOff(cwd);
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...(mcp !== null ? { mcp } : {}), agent: { [OPENCODE_BRAIN_AGENT]: opencodeBrainAgent() } }) };
}

/**
 * The same through the command line. Codex: its plugins and the user's MCP servers, each of which starts programs of its own on every
 * run (twenty for one short question, measured 2026-12-23), stay off; a server is named only when the user's file defines it, because
 * Codex refuses a setting for one it does not know.
 */
export function leanArgs(agentId: string, help: string, file = path.join(process.env.CODEX_HOME ?? path.join(home(), ".codex"), "config.toml")): string[] {
  if (agentId !== "codex" || !listsFlag(help, "--disable") || !listsFlag(help, "--config")) return [];
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch { /* no settings of its own */ }
  const names = new Set([...text.matchAll(/^\s*\[mcp_servers\.([\w-]+)\]/gm)].map((m) => m[1]!));
  return ["--disable", "plugins", ...[...names].flatMap((n) => ["-c", "mcp_servers." + n + ".enabled=false"])];
}

/**
 * The same for the desktop app of a product, when Harness-Studio starts it: with 16 local MCP servers in the user's OpenCode config,
 * opening the app started about a hundred programs (each server's npx, cmd and node), some with a terminal window of their own.
 * A copy the user opens is not touched.
 */
export function leanDesktopEnv(cli: string | undefined): Record<string, string> {
  if (cli !== "opencode") return {};
  const mcp = opencodeMcpOff(home());
  return mcp === null ? {} : { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp }) };
}

/**
 * Every MCP server the user's OpenCode files list, switched off; null when there is none. Each entry is complete: version 1 merges it
 * into the user's, but version 2 replaces the user's by it and drops one that has no type and command (so `{enabled: false}` alone
 * switched nothing off there, and opening the app started 231 programs). The stand-in command and address are never used.
 */
type McpOff = { type: "local"; command: string[]; enabled: false } | { type: "remote"; url: string; enabled: false };
function opencodeMcpOff(cwd: string): Record<string, McpOff> | null {
  const files = [
    path.join(home(), ".config", "opencode", "opencode.json"),
    path.join(home(), ".config", "opencode", "opencode.jsonc"),
    path.join(cwd, "opencode.json"),
    path.join(cwd, "opencode.jsonc"),
    path.join(cwd, ".opencode", "opencode.json"),
    path.join(cwd, ".opencode", "opencode.jsonc"),
  ];
  const found = new Map(files.flatMap(opencodeMcpNames));
  return found.size === 0 ? null : Object.fromEntries([...found].map(([name, remote]): [string, McpOff] => [name, remote ? { type: "remote", url: "http://127.0.0.1:9", enabled: false } : { type: "local", command: ["off"], enabled: false }]));
}

/**
 * The OpenCode agent Harness-Studio's ACP brain mode selects instead of "plan" (defect D-1, 2026-11-24). OpenCode's
 * plan mode injects "plan mode is active, do not edit, ask the user to approve", so models answered "plan only,
 * approve and I'll apply it" instead of emitting <tool_call>s. This agent has no plan reminder and a prompt that says
 * the model has no tools (the ACP client refuses any change it attempts).
 */
export const OPENCODE_BRAIN_AGENT = "vel-brain";
export function opencodeBrainAgent(): Record<string, unknown> {
  // `ask`, not `deny`, for the tools that change things: with a deny list OpenCode 1.19.5 never answered (90 s, no
  // events), and with no list at all the agent edited files itself without asking (real-apps run, 2026-11-25:
  // "Ran node --test: both tests pass", no harness write). `ask` makes it request permission, and the ACP client
  // refuses every non-read request (acp-brain.ts SAFE_KINDS), so Harness-Studio's own tools do the work.
  return {
    mode: "primary",
    description: "Harness-Studio brain: answers with text and <tool_call> blocks only; Harness-Studio runs every tool",
    prompt: "You are the reasoning part of a coding harness. You have no tools of your own: never call a tool and never ask the user for approval. Follow the task message exactly and reply with the <tool_call> blocks or the final answer it asks for.",
    permission: { edit: "ask", bash: "ask", webfetch: "ask", task: "ask" },
  };
}

const LIMIT_TEXT = /usage limit|rate limit|quota|out of credits|credit balance|exceeded your|too many requests|\b429\b|limit reached/i;

export interface CliRunResult {
  output: string;
  limitReached: boolean;
  exitCode: number | null;
}

/**
 * Runs one task with a CLI agent in `cwd`. The task text goes in a file the agent is told
 * to read, so nothing from it ever passes through a shell.
 */
export async function runCliAgent(agentId: string, task: string, cwd: string, access: AgentAccess, signal: AbortSignal, model?: string, opts: { fullConsent?: boolean } = {}): Promise<CliRunResult> {
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  if (def === undefined) throw new Error("Unknown agent: " + agentId);
  const file = await agentFile(def);
  if (file === null) throw new Error(def.name + " isn't installed or isn't on PATH.");
  const help = helpCache.get(def.id) ?? (await helpOf(file, def.helpArgs));
  helpCache.set(def.id, help);

  const dir = path.join(cwd, ".harness", "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const taskFile = path.join(dir, "task-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + ".md");
  fs.writeFileSync(taskFile, task, "utf-8");
  const relative = path.relative(cwd, taskFile).replace(/\\/g, "/");
  const prompt = "Do the task described in the file " + relative + " in this folder. Read that file first. When done, reply with what you did and what you found";
  const args = [...def.args(prompt, access, help), ...(model !== undefined && def.modelArgs !== undefined ? def.modelArgs(model) : [])];
  // Shell metacharacters matter only when the command goes through cmd (a .cmd/.bat shim); a program started
  // directly receives its arguments as they are. Control characters are refused either way.
  if (args.some((a) => /[\r\n\0]/.test(a)) || (isShim(file) && args.some((a) => /["%&|<>^!]/.test(a)))) throw new Error("Refusing to pass shell characters to " + def.name);
  assertFreshSession(agentId, args);
  assertNoDangerousFlag(args, access, opts.fullConsent ?? false);

  // The agent's base variables plus its vendor's own (agentEnv, security plan F10), not the whole environment.
  const env = agentEnv(agentId);
  const child = isShim(file)
    ? spawn(cmdJoin(file, args), { cwd, env, shell: process.env.ComSpec ?? "cmd.exe", windowsHide: true })
    : spawn(file, args, { cwd, env, windowsHide: true });
  child.stdin?.end();
  let out = "";
  const append = (chunk: Buffer): void => {
    out += chunk.toString("utf-8");
    if (out.length > 400_000) out = out.slice(-400_000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const kill = (): void => {
    if (child.pid !== undefined) void killTree(child.pid);
  };
  signal.addEventListener("abort", kill, { once: true });
  const timer = setTimeout(kill, 45 * 60_000);
  try {
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", (e) => {
        out += "\n" + e.message;
        resolve(-1);
      });
      child.on("close", (code) => resolve(code));
    });
    const text = out.trim();
    return { output: text, exitCode, limitReached: exitCode !== 0 && LIMIT_TEXT.test(text.slice(-4000)) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
    fs.rmSync(taskFile, { force: true });
  }
}

/* ------------------------------ MCP apps ------------------------------ */

export interface McpAppDef {
  id: string;
  name: string;
  /** Where its MCP settings live. */
  file: () => string;
  /** The key that holds the servers. */
  key: "mcpServers" | "servers";
  /** VS Code wants a type on each entry. */
  typed?: boolean;
  /** Installed, when the settings folder alone doesn't say (it may not exist yet). */
  present?: () => boolean;
}

const home = () => os.homedir();
const appData = () => process.env.APPDATA ?? path.join(home(), "AppData", "Roaming");

export const MCP_APPS: McpAppDef[] = [
  { id: "claude", name: "Claude Desktop", file: () => process.platform === "darwin" ? path.join(home(), "Library", "Application Support", "Claude", "claude_desktop_config.json") : path.join(appData(), "Claude", "claude_desktop_config.json"), key: "mcpServers" },
  { id: "cursor", name: "Cursor", file: () => path.join(home(), ".cursor", "mcp.json"), key: "mcpServers" },
  { id: "windsurf", name: "Windsurf", file: () => path.join(home(), ".codeium", "windsurf", "mcp_config.json"), key: "mcpServers" },
  { id: "vscode", name: "Visual Studio Code", file: () => process.platform === "darwin" ? path.join(home(), "Library", "Application Support", "Code", "User", "mcp.json") : path.join(appData(), "Code", "User", "mcp.json"), key: "servers", typed: true },
  { id: "antigravity", name: "Antigravity IDE", file: () => path.join(home(), ".gemini", "antigravity", "mcp_config.json"), key: "mcpServers" },
  { id: "lmstudio", name: "LM Studio", file: () => path.join(home(), ".lmstudio", "mcp.json"), key: "mcpServers" },
  { id: "gemini-cli", name: "Gemini CLI", file: () => path.join(home(), ".gemini", "settings.json"), key: "mcpServers" },
  // Codebuff's docs: `.agents/mcp.json`, looked up in the project, its parent, then the home folder.
  { id: "freebuff", name: "Freebuff", file: () => path.join(home(), ".agents", "mcp.json"), key: "mcpServers", present: () => onPath("freebuff") },
];

/** True when a command is on PATH (where.exe / which), checked without running it. */
function onPath(command: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  return (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).some((dir) => dir !== "" && exts.some((ext) => fs.existsSync(path.join(dir, command + ext.toLowerCase())) || fs.existsSync(path.join(dir, command + ext))));
}

/** Whether the app seems installed: its settings folder exists. */
export function mcpAppPresent(app: McpAppDef): boolean {
  if (app.present !== undefined) return app.present();
  return fs.existsSync(path.dirname(app.file()));
}

export function mcpAppConnected(app: McpAppDef): boolean {
  try {
    const doc = JSON.parse(fs.readFileSync(app.file(), "utf-8")) as Record<string, Record<string, unknown> | undefined>;
    return doc[app.key]?.["the-vel"] !== undefined;
  } catch {
    return false;
  }
}

/** Adds Harness-Studio to one app's MCP settings, keeping a copy of the file as it was. */
export function connectMcpApp(app: McpAppDef, entry: { command: string; args: string[] }): string {
  const file = app.file();
  let doc: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, "utf-8");
    try {
      doc = text.trim() === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      throw new Error(app.name + "'s settings aren't plain JSON, so Harness-Studio won't change them: " + file);
    }
    fs.copyFileSync(file, file + ".before-the-vel.bak");
  }
  const servers = typeof doc[app.key] === "object" && doc[app.key] !== null ? (doc[app.key] as Record<string, unknown>) : {};
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...doc, [app.key]: { ...servers, "the-vel": app.typed === true ? { type: "stdio", ...entry } : entry } }, null, 2) + "\n", "utf-8");
  return file;
}
