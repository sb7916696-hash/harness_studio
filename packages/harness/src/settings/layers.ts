/**
 * Settings layering, from the public "settings" docs: user, project, local and
 * managed scopes with a documented precedence (managed > local > project > user).
 * Scalars: the higher scope wins. Objects merge key by key. Arrays (permission
 * lists, for example) concatenate across scopes without duplicates.
 *
 * Project and local files can run commands or loosen approvals, so, as in the
 * workspace trust model, they are skipped for a folder that is not trusted.
 * The managed file is for an organisation or administrator: it is read from a
 * fixed machine-wide place, wins over everything, and its deny rules are
 * always enforced.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SettingsScope = "user" | "project" | "local" | "managed" | "flag";

export interface SettingsSource {
  scope: SettingsScope;
  file: string;
  /** the file exists and parsed */
  loaded: boolean;
  /** why it was not applied (untrusted folder, parse error), if it was not */
  note?: string;
}

export interface LayeredSettings {
  merged: Record<string, unknown>;
  sources: SettingsSource[];
  /** which scope supplied each top-level key's final value */
  origin: Record<string, SettingsScope>;
}

/** Same keys the workspace trust store gates: they start processes or loosen approvals. */
export const TRUST_GATED_KEYS = ["hooks", "mcpServers", "customProviders", "permissionMode", "permissions", "lspServers"] as const;

const PRECEDENCE: SettingsScope[] = ["user", "project", "local", "flag", "managed"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Where the managed settings file lives; `THEVEL_MANAGED_SETTINGS` overrides it. */
export function managedSettingsPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.THEVEL_MANAGED_SETTINGS;
  if (override !== undefined && override !== "") return override;
  if (platform === "win32") return path.join(env.ProgramData ?? "C:\\ProgramData", "HarnessStudio", "managed-settings.json");
  if (platform === "darwin") return "/Library/Application Support/HarnessStudio/managed-settings.json";
  return "/etc/harness-studio/managed-settings.json";
}

export function mergeSettings(lower: Record<string, unknown>, higher: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...lower };
  for (const [key, value] of Object.entries(higher)) {
    const base = out[key];
    if (Array.isArray(base) && Array.isArray(value)) {
      out[key] = [...base, ...value.filter((v) => !base.some((b) => JSON.stringify(b) === JSON.stringify(v)))];
    } else if (isRecord(base) && isRecord(value)) {
      out[key] = mergeSettings(base, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function readJson(file: string): { doc?: Record<string, unknown>; note?: string } {
  if (!fs.existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    return isRecord(parsed) ? { doc: parsed } : { note: "not a JSON object" };
  } catch (e) {
    return { note: "unreadable: " + (e as Error).message };
  }
}

export interface LayerOptions {
  cwd: string;
  home?: string;
  /** whether the folder is trusted (project and local files apply only then) */
  trusted: boolean;
  managedFile?: string;
  /** `--settings` content, applied above local and below managed */
  flagSettings?: Record<string, unknown>;
}

export function loadLayeredSettings(opts: LayerOptions): LayeredSettings {
  const home = opts.home ?? os.homedir();
  const files: Array<{ scope: SettingsScope; file: string }> = [
    { scope: "user", file: path.join(home, ".harness", "settings.json") },
    { scope: "project", file: path.join(path.resolve(opts.cwd), ".harness", "settings.json") },
    { scope: "local", file: path.join(path.resolve(opts.cwd), ".harness", "settings.local.json") },
    { scope: "managed", file: opts.managedFile ?? managedSettingsPath() },
  ];
  const sources: SettingsSource[] = [];
  const docs = new Map<SettingsScope, Record<string, unknown>>();
  for (const f of files) {
    const read = readJson(f.file);
    if (read.doc === undefined) {
      sources.push({ scope: f.scope, file: f.file, loaded: false, ...(read.note !== undefined ? { note: read.note } : {}) });
      continue;
    }
    let doc = read.doc;
    let note: string | undefined;
    if ((f.scope === "project" || f.scope === "local") && !opts.trusted) {
      const gated = TRUST_GATED_KEYS.filter((k) => doc[k] !== undefined);
      if (gated.length > 0) {
        doc = Object.fromEntries(Object.entries(doc).filter(([k]) => !(TRUST_GATED_KEYS as readonly string[]).includes(k)));
        note = "folder not trusted: ignored " + gated.join(", ");
      }
    }
    docs.set(f.scope, doc);
    sources.push({ scope: f.scope, file: f.file, loaded: true, ...(note !== undefined ? { note } : {}) });
  }
  if (opts.flagSettings !== undefined) {
    docs.set("flag", opts.flagSettings);
    sources.push({ scope: "flag", file: "--settings", loaded: true });
  }
  let merged: Record<string, unknown> = {};
  const origin: Record<string, SettingsScope> = {};
  for (const scope of PRECEDENCE) {
    const doc = docs.get(scope);
    if (doc === undefined) continue;
    merged = mergeSettings(merged, doc);
    for (const key of Object.keys(doc)) origin[key] = scope;
  }
  return { merged, sources, origin };
}

/** Deny rules from the managed file; empty when there is none. */
export function managedDenyRules(file: string = managedSettingsPath()): string[] {
  const doc = readJson(file).doc;
  const deny = isRecord(doc?.permissions) ? doc.permissions.deny : undefined;
  return Array.isArray(deny) ? deny.filter((d): d is string => typeof d === "string" && d !== "") : [];
}

/** Text for `/config`: each effective top-level setting with the scope it came from. */
export function describeSettings(layered: LayeredSettings): string {
  const lines = ["Settings files (lowest to highest precedence):"];
  for (const s of layered.sources) {
    lines.push("  " + s.scope.padEnd(8) + (s.loaded ? "loaded  " : "absent  ") + s.file + (s.note !== undefined ? "  (" + s.note + ")" : ""));
  }
  const keys = Object.keys(layered.merged).sort();
  lines.push("", keys.length === 0 ? "No settings are set." : "Effective settings:");
  for (const key of keys) {
    const value = JSON.stringify(layered.merged[key]);
    lines.push("  " + key + " = " + (value.length > 100 ? value.slice(0, 97) + "..." : value) + "  [" + (layered.origin[key] ?? "user") + "]");
  }
  return lines.join("\n");
}
