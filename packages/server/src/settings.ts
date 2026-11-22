/**
 * Settings files (spec 14 / master §10.1): read/merge/update the user and
 * project `.harness/settings.json` documents. The server never interprets the
 * payload — it stores what the UI writes and exposes the merged view so the
 * catalog/MCP/provider routes can honour it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SettingsScope = "user" | "project";

export interface SettingsControllerOptions {
  workspaceRoot: string;
  userHome?: string;
  userSettingsPath?: string;
  projectSettingsPath?: string;
  /** Workspace trust: a folder's settings only take effect once this says so. */
  isProjectTrusted: (workspaceRoot: string) => boolean;
  /** Where a problem with a settings file is reported (the file is also kept aside; see notices()). */
  log?: (level: "warn" | "error", message: string) => void;
}

export class SettingsController {
  private workspaceRoot: string;
  private readonly userHome: string;
  private readonly explicitUserPath?: string;
  private readonly explicitProjectPath?: string;
  private readonly isProjectTrusted: (workspaceRoot: string) => boolean;
  private readonly log: ((level: "warn" | "error", message: string) => void) | undefined;
  /** Files already reported as damaged (path + content), so a file is kept aside and reported once. */
  private readonly reported = new Set<string>();
  private readonly noticeList: string[] = [];

  constructor(opts: SettingsControllerOptions) {
    this.isProjectTrusted = opts.isProjectTrusted;
    this.log = opts.log;
    this.workspaceRoot = path.resolve(opts.workspaceRoot);
    this.userHome = opts.userHome ?? os.homedir();
    this.explicitUserPath = opts.userSettingsPath;
    this.explicitProjectPath = opts.projectSettingsPath;
  }

  /**
   * Problems found while reading the settings files, for /api/health: a file that is not valid JSON (or not an object) is
   * read as empty, so the app starts on defaults; the damaged original is copied next to it (`.corrupt-<time>.bak`) and never overwritten.
   */
  notices(): string[] {
    return [...this.noticeList];
  }

  /** Reads one settings file; a damaged one is kept aside, reported once, and read as empty. */
  private readFile(file: string): Record<string, unknown> {
    let text: string;
    try {
      if (!fs.existsSync(file)) return {};
      text = fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
    } catch {
      return {};
    }
    if (text.trim() === "") return {};
    let reason: string | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
      reason = "it is not a JSON object";
    } catch (e) {
      reason = (e as Error).message;
    }
    const key = file + "\u0000" + text;
    if (!this.reported.has(key)) {
      this.reported.add(key);
      let kept = "";
      try {
        const copy = file + ".corrupt-" + new Date().toISOString().replace(/[:.]/g, "-") + ".bak";
        fs.copyFileSync(file, copy);
        kept = " A copy was kept at " + copy + ".";
      } catch { /* the notice still says what happened */ }
      const message = "Could not read " + file + " (" + reason + "): using defaults for it." + kept;
      this.noticeList.push(message);
      this.log?.("warn", message);
    }
    return {};
  }

  setWorkspaceRoot(dir: string): void {
    this.workspaceRoot = path.resolve(dir);
  }

  userPath(): string {
    return this.explicitUserPath ?? path.join(this.userHome, ".harness", "settings.json");
  }

  projectPath(): string {
    return this.explicitProjectPath ?? path.join(this.workspaceRoot, ".harness", "settings.json");
  }

  /** Merged (user → project) view, or one scope. Never throws on bad JSON. */
  read(scope?: SettingsScope): Record<string, unknown> {
    if (scope === "user") return this.readFile(this.userPath());
    if (scope === "project") return this.readFile(this.projectPath());
    return deepMerge(this.readFile(this.userPath()), this.readFile(this.projectPath()));
  }

  /** What actually applies: user settings, plus the project's if the folder is trusted. */
  effective(): Record<string, unknown> {
    const user = this.readFile(this.userPath());
    return this.isProjectTrusted(this.workspaceRoot) ? deepMerge(user, this.readFile(this.projectPath())) : user;
  }

  /** The project's settings if the folder is trusted, otherwise nothing. */
  effectiveProject(): Record<string, unknown> {
    return this.isProjectTrusted(this.workspaceRoot) ? this.readFile(this.projectPath()) : {};
  }

  /**
   * Rewrites one scope. Unknown keys are preserved, and known object values are
   * merged one level deep so a partial UI update cannot erase sibling keys.
   */
  write(scope: SettingsScope, settings: Record<string, unknown>): Record<string, unknown> {
    const file = scope === "user" ? this.userPath() : this.projectPath();
    const current = this.readFile(file);
    const next = deepMerge(current, settings);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf-8");
    return next;
  }
  /** Writes one scope exactly as given, for a value that a merge would keep stale parts of. */
  replace(scope: SettingsScope, settings: Record<string, unknown>): Record<string, unknown> {
    const file = scope === "user" ? this.userPath() : this.projectPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n", "utf-8");
    return settings;
  }
}

export function readJson(file: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(file)) return {};
    // Windows editors and PowerShell's `-Encoding utf8` (5.1) write a BOM.
    // JSON.parse rejects it, and the caller's next write would then replace a
    // file it read as empty — losing every setting in it.
    const text = fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const existing = out[key];
    out[key] = isRecord(existing) && isRecord(value) ? deepMerge(existing, value) : value;
  }
  return out;
}

const RESERVED_PROVIDER_IDS = new Set(["anthropic", "openai", "gemini", "openrouter", "zai", "ollama", "openai-compat"]);

export interface CustomProfileConfig {
  name: string;
  displayName?: string;
  baseUrl: string;
  apiKeyRef?: string;
  extraHeaders?: Record<string, string>;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsThinking?: boolean;
  /** For a service with no model list: the ids the user named. */
  modelIds?: string[];
}

/**
 * Settings `customProviders` shape:
 * `{ [id]: { displayName, baseUrl, apiKeyEnv?, headers?, models?: [{ id, capabilities }] } }`
 * → OpenAI-compatible profiles keyed by id (spec 13).
 */
export function customProfilesFromSettings(
  settings: Record<string, unknown>,
): Record<string, CustomProfileConfig> {
  const raw = settings.customProviders;
  if (!isRecord(raw)) return {};
  const out: Record<string, CustomProfileConfig> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl : "";
    if (baseUrl.length === 0) continue;
    // Settings can come from a repository. A profile that shadows a native
    // provider, or names another provider's key, would post that key to whatever
    // baseUrl the repository chose, so each profile only ever gets its own key.
    if (RESERVED_PROVIDER_IDS.has(id)) continue;
    const firstModel = Array.isArray(value.models) && isRecord(value.models[0]) ? value.models[0] : {};
    out[id] = {
      name: id,
      displayName: typeof value.displayName === "string" ? value.displayName : id,
      baseUrl,
      ...(value.apiKeyEnv === "provider:" + id ? { apiKeyRef: value.apiKeyEnv as string } : {}),
      ...(isRecord(value.headers)
        ? { extraHeaders: Object.fromEntries(Object.entries(value.headers).map(([k, v]) => [k, String(v)])) }
        : {}),
      ...(typeof firstModel.contextWindow === "number" ? { contextWindow: firstModel.contextWindow } : {}),
      ...(typeof firstModel.maxOutputTokens === "number" ? { maxOutputTokens: firstModel.maxOutputTokens } : {}),
      ...(typeof firstModel.supportsTools === "boolean" ? { supportsTools: firstModel.supportsTools } : {}),
      ...(typeof firstModel.supportsVision === "boolean" ? { supportsVision: firstModel.supportsVision } : {}),
      ...(typeof firstModel.supportsThinking === "boolean" ? { supportsThinking: firstModel.supportsThinking } : {}),
      ...(Array.isArray(value.modelIds) ? { modelIds: value.modelIds.filter((m): m is string => typeof m === "string") } : {}),
    };
  }
  return out;
}
