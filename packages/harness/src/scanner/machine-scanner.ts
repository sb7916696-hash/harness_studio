/**
 * Machine-wide scanner (harness CLI): discovers every CLI coding agent, desktop
 * AI application, local model runtime, and supported external application (such as
 * Blender, VS Code, Cursor, Docker) installed on this PC, probes each read-only
 * with `--version`/`--help` (never spending quota or signing in), and caches the
 * discovery record to `~/.harness/machine-scan.json` (never clobbering the server's
 * `cli-connections.json`).
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

export type AppKind = "cli" | "desktop" | "runtime" | "external";

export interface DiscoveredApp {
  id: string;
  name: string;
  kind: AppKind;
  /** Resolved executable path (may be null when only on PATH or Start Menu). */
  exe: string | null;
  /** `opencode`, `claude`, `codex`, `gemini`, `blender`, ... */
  family: string;
  version: string | null;
  /** How the router/harness can reach it: cli-acp | local-http | mcp-server | cli-headless | pty | desktop-vlm | external-mcp | unknown. */
  transport: string;
  /** One-line reason this app is / isn't usable right now. */
  state: string;
  /** Whether a prompt or integration can run immediately. */
  usable: boolean;
  /** Suggested permission flags for the CLI headless way, if any. */
  approvalFlags: string[];
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // kept for 6 h

/** CLI coding agents: executable name -> family + preferred transport fallback. */
const CLI_AGENTS: Record<string, { family: string; transport: string }> = {
  opencode: { family: "opencode", transport: "local-http" },
  claude: { family: "claude", transport: "cli-headless" },
  codex: { family: "codex", transport: "cli-headless" },
  gemini: { family: "gemini", transport: "cli-headless" },
  qwen: { family: "qwen", transport: "cli-headless" },
  aider: { family: "aider", transport: "cli-headless" },
  goose: { family: "goose", transport: "cli-acp" },
  copilot: { family: "copilot", transport: "cli-acp" },
  vibe: { family: "vibe", transport: "cli-headless" },
  agy: { family: "antigravity", transport: "cli-acp" },
  antigravity: { family: "antigravity", transport: "cli-acp" },
  auggie: { family: "auggie", transport: "cli-acp" },
  iflow: { family: "iflow", transport: "cli-acp" },
  freebuff: { family: "freebuff", transport: "pty" },
  cline: { family: "cline", transport: "cli-acp" },
  hermes: { family: "hermes", transport: "cli-acp" },
  crush: { family: "crush", transport: "cli-headless" },
  droid: { family: "droid", transport: "cli-headless" },
  amp: { family: "amp", transport: "cli-headless" },
  ollama: { family: "ollama", transport: "local-http" },
};

/** Desktop AI applications & external tools: match keyword -> metadata. */
const DESKTOP_AND_EXTERNAL: Array<{ key: string; name: string; family: string; kind: AppKind; transport: string; match: string[]; preferredExe?: string }> = [
  { key: "chatgpt", name: "ChatGPT Desktop", family: "chatgpt", kind: "desktop", transport: "desktop-vlm", match: ["chatgpt", "openai.chatgpt"], preferredExe: "ChatGPT" },
  { key: "codex-desktop", name: "Codex Desktop", family: "codex-desktop", kind: "desktop", transport: "desktop-vlm", match: ["openai.codex"], preferredExe: "Codex" },
  { key: "claude-desktop", name: "Claude Desktop", family: "claude-desktop", kind: "desktop", transport: "mcp-worker", match: ["anthropicclaude", "claude desktop", "\\claude\\"], preferredExe: "claude" },
  { key: "opencode-desktop", name: "OpenCode Desktop", family: "opencode-desktop", kind: "desktop", transport: "desktop-vlm", match: ["opencode-aidesktop", "opencode desktop", "@opencode-aidesktop"], preferredExe: "OpenCode" },
  { key: "gemini-app", name: "Gemini Desktop", family: "gemini-app", kind: "desktop", transport: "desktop-vlm", match: ["geminiapplauncher", "\\google\\gemini\\"], preferredExe: "Gemini" },
  { key: "freebuff-desktop", name: "Freebuff Desktop", family: "freebuff", kind: "desktop", transport: "desktop-vlm", match: ["codebufffreebuff", "freebuff"], preferredExe: "Freebuff" },
  { key: "antigravity-desktop", name: "Antigravity Desktop", family: "antigravity", kind: "desktop", transport: "desktop-vlm", match: ["\\programs\\antigravity", "antigravity.exe"], preferredExe: "Antigravity" },
  { key: "antigravity-ide", name: "Antigravity IDE", family: "antigravity-ide", kind: "external", transport: "external-mcp", match: ["antigravity ide", "antigravity-ide"] },
  { key: "freecode", name: "Freecode", family: "freecode", kind: "desktop", transport: "desktop-vlm", match: ["\\programs\\freecode", "freecode.exe"], preferredExe: "freecode" },
  { key: "workbuddy", name: "WorkBuddy AI", family: "workbuddy", kind: "desktop", transport: "desktop-vlm", match: ["workbuddy"], preferredExe: "WorkBuddyAI" },
  { key: "cursor", name: "Cursor", family: "cursor", kind: "desktop", transport: "mcp-worker", match: ["cursor"], preferredExe: "Cursor" },
  { key: "windsurf", name: "Windsurf", family: "windsurf", kind: "desktop", transport: "mcp-worker", match: ["windsurf"], preferredExe: "Windsurf" },
  { key: "zed", name: "Zed", family: "zed", kind: "external", transport: "external-mcp", match: ["\\zed", "zed.exe"], preferredExe: "Zed" },
  { key: "kiro", name: "Kiro", family: "kiro", kind: "desktop", transport: "desktop-vlm", match: ["\\kiro", "kiro.exe"], preferredExe: "Kiro" },
  { key: "trae", name: "Trae", family: "trae", kind: "desktop", transport: "desktop-vlm", match: ["\\trae", "trae.exe"], preferredExe: "Trae" },
  { key: "vscode", name: "Visual Studio Code", family: "vscode", kind: "external", transport: "mcp-worker", match: ["microsoft vs code", "code.exe"], preferredExe: "Code.exe" },
  { key: "lmstudio", name: "LM Studio", family: "lmstudio", kind: "runtime", transport: "local-http", match: ["lm studio", "lmstudio"], preferredExe: "LM Studio" },
  { key: "ollama-desktop", name: "Ollama", family: "ollama", kind: "runtime", transport: "local-http", match: ["ollama"], preferredExe: "ollama" },
  { key: "jan", name: "Jan", family: "jan", kind: "runtime", transport: "local-http", match: ["\\jan", "jan.exe"], preferredExe: "Jan" },
  { key: "msty", name: "Msty", family: "msty", kind: "desktop", transport: "desktop-vlm", match: ["msty"], preferredExe: "Msty" },
  { key: "gpt4all", name: "GPT4All", family: "gpt4all", kind: "runtime", transport: "local-http", match: ["gpt4all"], preferredExe: "chat" },
  { key: "blender", name: "Blender", family: "blender", kind: "external", transport: "external-mcp", match: ["blender"], preferredExe: "blender.exe" },
  { key: "docker", name: "Docker Desktop", family: "docker", kind: "external", transport: "external-mcp", match: ["dockerdesktop", "docker desktop"], preferredExe: "Docker Desktop.exe" },
];

export function isWindows(): boolean {
  return process.platform === "win32";
}

function which(exe: string): string | null {
  const exts = isWindows() ? [".cmd", ".exe", ".bat", ".ps1"] : [""];
  const home = os.homedir();
  const extraDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "bin"),
    ...(isWindows()
      ? [
          path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "agy", "bin"),
          path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "hermes", "bin"),
          path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm"),
        ]
      : ["/usr/local/bin", "/opt/homebrew/bin"]),
  ];
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...extraDirs].filter((d) => d !== "");
  for (const dir of dirs) {
    for (const ext of exts) {
      const cand = path.join(dir, exe + ext);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

/** Run `--version` or `--help` safely (no shell window, bounded timeout). */
function probeExe(exe: string, args: string[]): { ok: boolean; out: string; err: string; ms: number } {
  const start = Date.now();
  const isCmd = isWindows() && /\.(cmd|bat)$/i.test(exe);
  const isPs1 = isWindows() && /\.ps1$/i.test(exe);
  try {
    const out = isCmd
      ? execFileSync("cmd.exe", ["/d", "/s", "/c", exe, ...args], {
          encoding: "utf-8",
          maxBuffer: 200_000,
          timeout: 2_500,
          windowsHide: true,
        })
      : isPs1
        ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", exe, ...args], {
            encoding: "utf-8",
            maxBuffer: 200_000,
            timeout: 2_500,
            windowsHide: true,
          })
        : execFileSync(exe, args, {
            encoding: "utf-8",
            maxBuffer: 200_000,
            timeout: 2_500,
            windowsHide: true,
          });
    return { ok: true, out: String(out), err: "", ms: Date.now() - start };
  } catch (e) {
    const err = e instanceof Error ? (e as { stderr?: string }).stderr ?? e.message : String(e);
    return { ok: false, out: "", err: String(err), ms: Date.now() - start };
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? "";
}

/** Extract installed package version from a Windows npm `.cmd` shim without spawning Node/PowerShell. */
function readShimVersion(exePath: string): string | null {
  if (!isWindows() || !/\.cmd$/i.test(exePath)) return null;
  try {
    const content = fs.readFileSync(exePath, "utf-8");
    const match = /node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)[\\/]/.exec(content);
    if (match?.[1] === undefined) return null;
    const pkgJson = path.join(path.dirname(exePath), "node_modules", match[1], "package.json");
    if (!fs.existsSync(pkgJson)) return null;
    const parsed = JSON.parse(fs.readFileSync(pkgJson, "utf-8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function findExeInDir(dir: string, preferred: string, depth = 2): string | null {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile() && /\.exe$/i.test(e.name) && !/uninst|update|helper|crashpad/i.test(e.name));
    const exact = files.find((e) => e.name.toLowerCase().includes(preferred.toLowerCase()));
    if (exact !== undefined) return path.join(dir, exact.name);
    if (files.length === 1) return path.join(dir, files[0]!.name);
    if (depth > 0) {
      for (const sub of entries) {
        if (!sub.isDirectory()) continue;
        const hit = findExeInDir(path.join(dir, sub.name), preferred, depth - 1);
        if (hit !== null) return hit;
      }
    }
  } catch { /* ignore unreadable dirs */ }
  return null;
}

interface AppHint {
  label: string;
  exe: string | null;
  dir?: string;
  preferred?: string;
}

/** Collects installed app hints from Windows Registry + Start Menu + Store WindowsApps without deep-crawling unrelated dirs. */
function windowsAppHints(home: string): AppHint[] {
  const hints: AppHint[] = [];
  const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roots = [
    path.join(local, "Programs"),
    path.join(local, "Microsoft", "WindowsApps"),
    process.env.PROGRAMFILES ?? "C:\\Program Files",
    process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
  ];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
          hints.push({ label: full, exe: null, dir: full, preferred: entry.name });
        } else if (entry.isFile() && /\.exe$/i.test(entry.name)) {
          hints.push({ label: full, exe: full });
        }
      }
    } catch { /* best-effort */ }
  }
  try {
    const ps = [
      "Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue |",
      "Where-Object { $_.DisplayName } | ForEach-Object { [pscustomobject]@{ label = ($_.DisplayName + ' ' + $_.InstallLocation); exe = ($_.DisplayIcon -replace ',\\s*-?\\d+$','' -replace '^\"|\"$','') } } | ConvertTo-Json -Compress",
    ].join(" ");
    const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf-8",
      maxBuffer: 4_000_000,
      timeout: 5_000,
      windowsHide: true,
    }).trim();
    if (raw !== "") {
      const parsed = JSON.parse(raw) as Array<{ label?: string; exe?: string }> | { label?: string; exe?: string };
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (typeof item.label === "string") {
          hints.push({ label: item.label, exe: typeof item.exe === "string" && item.exe !== "" ? item.exe : null });
        }
      }
    }
  } catch { /* best-effort */ }
  return hints;
}

export interface ScanOptions {
  /** Where to write the discovery record. Default ~/.harness/machine-scan.json. */
  outFile?: string;
  /** Force a re-scan even if the cache is fresh. */
  force?: boolean;
  /** Probe `--version` via child process for non-npm binaries (default false for fast laptop scans). */
  probeVersions?: boolean;
}

export interface ScanResult {
  apps: DiscoveredApp[];
  scannedAt: number;
  fromCache: boolean;
}

/** Scan the machine once and (optionally) persist the record. */
export function scanMachine(opts: ScanOptions = {}): ScanResult {
  const outFile = opts.outFile ?? path.join(os.homedir(), ".harness", "machine-scan.json");
  const home = os.homedir();

  if (!opts.force && fs.existsSync(outFile)) {
    try {
      const stat = fs.statSync(outFile);
      if (Date.now() - stat.mtimeMs < CACHE_TTL_MS) {
        const existing = JSON.parse(fs.readFileSync(outFile, "utf-8")) as { apps?: DiscoveredApp[]; scannedAt?: number };
        return {
          apps: (existing.apps ?? []).map((a) => a),
          scannedAt: existing.scannedAt ?? 0,
          fromCache: true,
        };
      }
    } catch { /* fall through to rescan */ }
  }

  const apps: DiscoveredApp[] = [];
  const seen = new Set<string>();

  // 1. CLI agents on PATH (fast read-only probe)
  for (const exe of Object.keys(CLI_AGENTS)) {
    const resolved = which(exe);
    if (resolved === null || seen.has(exe)) continue;
    seen.add(exe);
    const info = CLI_AGENTS[exe];
    if (info === undefined) continue;
    const shimVersion = readShimVersion(resolved);
    const probe = shimVersion === null && opts.probeVersions === true ? probeExe(resolved, ["--version"]) : { ok: false, out: "" };
    const version = shimVersion ?? (probe.ok ? firstLine(probe.out) : null);
    const state = `found on PATH (${resolved})`;
    apps.push({
      id: `cli-${exe}`,
      name: exe.charAt(0).toUpperCase() + exe.slice(1),
      kind: exe === "ollama" ? "runtime" : "cli",
      exe: resolved,
      family: info.family,
      version,
      transport: info.transport,
      state,
      usable: true,
      approvalFlags: [],
    });
  }

  // 2. Desktop AI & External apps across install roots, Store apps, and registry
  const hints: AppHint[] = isWindows()
    ? windowsAppHints(home)
    : [path.join(home, "Applications"), "/Applications", "/usr/local/bin", "/opt"].flatMap((root) => {
        try {
          return fs.readdirSync(root, { withFileTypes: true }).map((e) => ({ label: path.join(root, e.name), exe: path.join(root, e.name) }));
        } catch {
          return [];
        }
      });

  for (const spec of DESKTOP_AND_EXTERNAL) {
    const hit = hints.find((h) => spec.match.some((m) => h.label.toLowerCase().includes(m)));
    if (hit === undefined) continue;
    const foundExe = hit.exe ?? (hit.dir !== undefined ? findExeInDir(hit.dir, spec.preferredExe ?? hit.preferred ?? spec.family) : null);
    apps.push({
      id: `${spec.kind}-${spec.key}`,
      name: spec.name,
      kind: spec.kind,
      exe: foundExe,
      family: spec.family,
      version: null,
      transport: spec.transport,
      state: foundExe !== null ? `installed at ${foundExe}` : `installed (${hit.label.slice(0, 120)})`,
      usable: true,
      approvalFlags: [],
    });
  }

  apps.sort((a, b) => (a.usable === b.usable ? a.name.localeCompare(b.name) : a.usable ? -1 : 1));

  const result: ScanResult = { apps, scannedAt: Date.now(), fromCache: false };
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({ version: 1, apps, scannedAt: result.scannedAt }, null, 2));
  } catch { /* persistence is best-effort */ }
  return result;
}
