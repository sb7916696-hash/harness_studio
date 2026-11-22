/**
 * Models and providers named in apps' own config files: OpenCode, Claude Code, Codex, Gemini CLI,
 * aider, Continue. Only provider ids, model names and base URLs are picked, by name. A field
 * whose name suggests a credential is never read into the report; whether one is present is
 * recorded as a yes/no and nothing else. Files are read-only and size-capped.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { paramsFromName, purposeFromName, quantFromName } from "./names.js";
import { CREDENTIAL_NAME, safeUrl } from "./redact.js";
import { isLocalUrl } from "./runtimes.js";
import type { Partial_ } from "./runtimes.js";

const MAX_BYTES = 512 * 1024;
const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llama.cpp", "llamacpp", "jan", "localai"]);

export async function readText(file: string, maxBytes = MAX_BYTES): Promise<string | null> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > maxBytes) return null;
    return await fs.readFile(file, "utf-8");
  } catch {
    return null;
  }
}

/** JSON with // and /* comments and trailing commas (opencode.jsonc). */
export function parseJsonc(text: string): unknown {
  const stripped = text.replace(/^\uFEFF/, "").replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s: string | undefined) => s ?? "").replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(stripped);
}

export const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" && v.length < 200 ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export interface ConfigContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Localhost ports a runtime answered on in this scan. */
  livePorts: Set<number>;
}

interface Seen { app: string; appName: string; provider: string | null; model: string; baseUrl?: string | null; hasCredential?: boolean; contextWindow?: number | null; tools?: boolean | null; reasoning?: boolean | null; note?: string }

function toModel(s: Seen, ctx: ConfigContext): Partial_ {
  const url = s.baseUrl ?? null;
  const localProvider = s.provider !== null && LOCAL_PROVIDERS.has(s.provider.toLowerCase());
  const localUrl = url !== null && isLocalUrl(url);
  const local = localProvider || localUrl;
  let access: Partial_["access"];
  let accessNote: string;
  if (local) {
    const port = url !== null ? Number(new URL(url).port || 80) : null;
    const live = port !== null ? ctx.livePorts.has(port) : s.provider !== null && s.provider.toLowerCase() === "ollama" ? ctx.livePorts.has(11434) : s.provider?.toLowerCase() === "lmstudio" ? ctx.livePorts.has(1234) : false;
    access = live ? "ready" : "runtime-not-running";
    accessNote = live ? s.appName + " is set to use it and its local server is running." : "Start the local server " + (s.provider ?? "") + " " + (url ?? "") + " that " + s.appName + " is set to use.";
  } else if (s.hasCredential === true) {
    access = "ready";
    accessNote = s.appName + " has a credential configured for " + (s.provider ?? "this provider") + " (not checked whether it is still valid).";
  } else {
    access = "needs-login";
    accessNote = "Make sure you are signed in to " + (s.provider ?? s.appName) + " in " + s.appName + " (or add its key there); the config holds no credential and sign-in is not visible from here.";
  }
  const id = s.app + "/" + (s.provider !== null ? s.provider + "/" : "") + s.model;
  return {
    id, modelId: (s.provider !== null && !s.model.startsWith(s.provider + "/") ? s.provider + "/" : "") + s.model, name: s.model, source: "app-config", alsoSeen: [], owner: s.app, ownerName: s.appName, provider: s.provider,
    location: url, diskPath: null, blobId: null, sizeBytes: null, format: local ? null : "remote", quantization: quantFromName(s.model), parameterSize: paramsFromName(s.model)?.label ?? null,
    contextWindow: s.contextWindow ?? null, toolCalling: s.tools ?? null, vision: null, reasoning: s.reasoning ?? null, purpose: purposeFromName(s.model) === "unknown" ? "chat" : purposeFromName(s.model),
    local, access, accessNote: s.note !== undefined ? s.note + " " + accessNote : accessNote,
  };
}

// ---------- OpenCode ----------

async function opencode(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  const xdg = ctx.env.XDG_CONFIG_HOME;
  const dirs = [path.join(xdg !== undefined && xdg !== "" ? xdg : path.join(ctx.home, ".config"), "opencode"), path.join(ctx.env.APPDATA ?? path.join(ctx.home, "AppData", "Roaming"), "opencode")];
  for (const dir of dirs) {
    for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) {
      const file = path.join(dir, name);
      const text = await readText(file);
      if (text === null) continue;
      let cfg: Record<string, unknown>;
      try { cfg = rec(parseJsonc(text)); } catch { continue; }
      used.push(file);
      for (const key of ["model", "small_model"]) {
        const m = str(cfg[key]);
        if (m !== null) {
          const [provider, ...rest] = m.split("/");
          out.push({ app: "opencode", appName: "OpenCode", provider: rest.length > 0 ? provider! : null, model: rest.length > 0 ? rest.join("/") : m, note: key === "model" ? "OpenCode's default model." : "OpenCode's small model." });
        }
      }
      for (const [pid, praw] of Object.entries(rec(cfg.provider))) {
        const p = rec(praw);
        const opts = rec(p.options);
        // Presence only: the value of anything credential-named is never read past this test.
        const hasCredential = Object.keys(opts).some((k) => CREDENTIAL_NAME.test(k) && opts[k] !== undefined && opts[k] !== "");
        const baseUrl = safeUrl(opts.baseURL ?? opts.baseUrl);
        for (const [mid, mraw] of Object.entries(rec(p.models))) {
          const m = rec(mraw);
          out.push({ app: "opencode", appName: "OpenCode", provider: pid, model: mid, baseUrl, hasCredential, contextWindow: num(rec(m.limit).context), tools: typeof m.tool_call === "boolean" ? m.tool_call : null, reasoning: typeof m.reasoning === "boolean" ? m.reasoning : null });
        }
      }
    }
  }
}

// ---------- Claude Code ----------

async function claude(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  const file = path.join(ctx.env.CLAUDE_CONFIG_DIR ?? path.join(ctx.home, ".claude"), "settings.json");
  const text = await readText(file);
  if (text === null) return;
  let cfg: Record<string, unknown>;
  try { cfg = rec(parseJsonc(text)); } catch { return; }
  used.push(file);
  const add = (model: string | null, note: string) => { if (model !== null) out.push({ app: "claude-code", appName: "Claude Code", provider: "anthropic", model, note, hasCredential: false }); };
  add(str(cfg.model), "Claude Code's configured model.");
  // Only the model-naming variables of the env block; its other entries (tokens) are never touched.
  const env = rec(cfg.env);
  for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]) add(str(env[k]), "Set in Claude Code's settings (" + k + ").");
}

// ---------- Codex (TOML, by line) ----------

async function codex(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  const file = path.join(ctx.env.CODEX_HOME ?? path.join(ctx.home, ".codex"), "config.toml");
  const text = await readText(file);
  if (text === null) return;
  used.push(file);
  let section = "";
  const providers = new Map<string, { baseUrl: string | null; name: string | null }>();
  let topModel: string | null = null;
  let topProvider: string | null = null;
  const profiles: Array<{ model: string; provider: string | null }> = [];
  let profile: { model: string | null; provider: string | null } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec !== null) {
      if (profile?.model != null) profiles.push({ model: profile.model, provider: profile.provider });
      profile = null;
      section = sec[1]!.trim();
      if (/^profiles\./.test(section)) profile = { model: null, provider: null };
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/.exec(line);
    if (kv === null || CREDENTIAL_NAME.test(kv[1]!)) continue;
    const [, k, v] = kv as unknown as [string, string, string];
    if (section === "") { if (k === "model") topModel = v; else if (k === "model_provider") topProvider = v; }
    else if (profile !== null) { if (k === "model") profile.model = v; else if (k === "model_provider") profile.provider = v; }
    else if (/^model_providers\./.test(section)) {
      const id = section.slice("model_providers.".length);
      const p = providers.get(id) ?? { baseUrl: null, name: null };
      if (k === "base_url") p.baseUrl = safeUrl(v);
      providers.set(id, p);
    }
  }
  if (profile !== null && (profile as { model: string | null }).model !== null) profiles.push({ model: (profile as { model: string }).model, provider: (profile as { provider: string | null }).provider });
  const push = (model: string, provider: string | null, note: string) => {
    const p = provider !== null ? providers.get(provider) : undefined;
    out.push({ app: "codex", appName: "Codex", provider: provider ?? "openai", model, baseUrl: p?.baseUrl ?? null, hasCredential: false, note });
  };
  if (topModel !== null) push(topModel, topProvider, "Codex's configured model.");
  for (const p of profiles) push(p.model, p.provider, "A Codex profile's model.");
}

// ---------- Gemini CLI ----------

async function gemini(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  const file = path.join(ctx.home, ".gemini", "settings.json");
  const text = await readText(file);
  if (text === null) return;
  let cfg: Record<string, unknown>;
  try { cfg = rec(parseJsonc(text)); } catch { return; }
  const m = str(cfg.model) ?? str(rec(cfg.model).name);
  if (m === null) return;
  used.push(file);
  out.push({ app: "gemini-cli", appName: "Gemini CLI", provider: "google", model: m, hasCredential: false, note: "Gemini CLI's configured model." });
}

// ---------- aider ----------

async function aider(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  for (const file of [path.join(ctx.home, ".aider.conf.yml"), path.join(ctx.home, ".aider.conf.yaml")]) {
    const text = await readText(file);
    if (text === null) continue;
    used.push(file);
    for (const raw of text.split(/\r?\n/)) {
      const m = /^(model|weak-model|editor-model)\s*:\s*["']?([^\s"'#]+)["']?/.exec(raw.trim());
      if (m === null || CREDENTIAL_NAME.test(m[1]!)) continue;
      const [provider, ...rest] = m[2]!.split("/");
      out.push({ app: "aider", appName: "aider", provider: rest.length > 0 ? provider! : null, model: rest.length > 0 ? rest.join("/") : m[2]!, hasCredential: false, note: "aider's " + m[1] + "." });
    }
  }
}

// ---------- Continue ----------

async function continueDev(ctx: ConfigContext, out: Seen[], used: string[]): Promise<void> {
  const dir = path.join(ctx.home, ".continue");
  const json = await readText(path.join(dir, "config.json"));
  if (json !== null) {
    try {
      const cfg = rec(parseJsonc(json));
      used.push(path.join(dir, "config.json"));
      for (const raw of Array.isArray(cfg.models) ? cfg.models : []) {
        const m = rec(raw);
        const model = str(m.model) ?? str(m.title);
        if (model === null) continue;
        out.push({ app: "continue", appName: "Continue", provider: str(m.provider), model, baseUrl: safeUrl(m.apiBase), hasCredential: Object.keys(m).some((k) => CREDENTIAL_NAME.test(k) && m[k] !== undefined && m[k] !== ""), contextWindow: num(m.contextLength) });
      }
    } catch { /* malformed config */ }
  }
  const yml = await readText(path.join(dir, "config.yaml"));
  if (yml !== null) {
    used.push(path.join(dir, "config.yaml"));
    // Items of the models: list, each starting with "- name:"; only provider, model and apiBase lines are read.
    let inModels = false;
    let cur: { model?: string; provider?: string; apiBase?: string; cred: boolean } | null = null;
    const flush = () => { if (cur?.model !== undefined) out.push({ app: "continue", appName: "Continue", provider: cur.provider ?? null, model: cur.model, baseUrl: safeUrl(cur.apiBase), hasCredential: cur.cred }); cur = null; };
    for (const raw of yml.split(/\r?\n/)) {
      if (/^\S/.test(raw)) { if (inModels) flush(); inModels = /^models\s*:/.test(raw); continue; }
      if (!inModels) continue;
      if (/^\s*-\s/.test(raw)) { flush(); cur = { cred: false }; }
      const line = raw.replace(/^\s*-\s*/, "").trim();
      const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
      if (kv === null || cur === null) continue;
      const v = kv[2]!.replace(/^["']|["']$/g, "").trim();
      if (CREDENTIAL_NAME.test(kv[1]!)) { if (v !== "") cur.cred = true; continue; }
      if (kv[1] === "model") cur.model = v;
      else if (kv[1] === "provider") cur.provider = v;
      else if (kv[1] === "apiBase") cur.apiBase = v;
    }
    if (inModels) flush();
  }
}

export interface ConfigScan { models: Partial_[]; files: string[] }

export async function scanConfigs(ctx: ConfigContext): Promise<ConfigScan> {
  const seen: Seen[] = [];
  const files: string[] = [];
  for (const reader of [opencode, claude, codex, gemini, aider, continueDev]) {
    try { await reader(ctx, seen, files); } catch { /* one unreadable config never stops the rest */ }
  }
  const models: Partial_[] = [];
  const ids = new Set<string>();
  for (const s of seen) {
    const m = toModel(s, ctx);
    if (ids.has(m.id)) continue;
    ids.add(m.id);
    models.push(m);
  }
  return { models, files };
}
