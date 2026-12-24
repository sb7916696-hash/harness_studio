/**
 * Applications, providers and models, tracked SEPARATELY and joined only here.
 *
 *  - an APPLICATION is something Harness-Studio can reach (a CLI agent, a desktop app, a local inference server, the direct provider API);
 *  - a PROVIDER is who serves the weights (anthropic, openrouter, a local llama-server...);
 *  - a MODEL EXPOSURE is one model as ONE application actually exposes it: the same model id listed by two apps is two rows.
 *
 * Every field is read from the app's own listing, its config or cache, the model pool, the provider settings, the router's resting
 * list or the app's control snapshot; a field nobody reported is null (or [] for lists), never a guess. A model is `selectable` only
 * when the application really lets the model be chosen (CLI: its help documents a model option; desktop: a model picker was found on
 * its window; local server and direct API: the request carries the model id) AND the app lists it as usable. No network call and no
 * model call is made here: it only joins data the other modules already hold.
 */
import type { AppCapabilities } from "../router/control.js";
import type { DesktopInspection } from "../router/desktop/inspect.js";
import type { Connectability } from "../desktop-scan.js";
import type { AppProfile, InventoryReport } from "./types.js";

export type ApplicationKind = "cli" | "desktop" | "ide" | "runtime" | "gateway" | "direct-api";
export type ProviderAuth = "none-needed" | "key-in-vault" | "app-login" | "needs-sign-in" | "needs-key" | "unknown";

export interface ApplicationRecord {
  appId: string;
  name: string;
  kind: ApplicationKind;
  installed: boolean;
  path: string | null;
  version: string | null;
  connectability: Connectability;
  connectabilityNote: string;
  /** The best control interface that works or is available (CLI-ACP, CLI-HEADLESS, LOCAL-HTTP, DESKTOP, OFFICIAL-API), else null. */
  connectionMethod: string | null;
  /** The app really lets a model be chosen (see the file header). */
  modelSelection: { supported: boolean; basis: string };
  /** Effort / reasoning levels the app accepts as a setting. */
  effortLevels: string[];
  /** Read-only look at the window, when the user's consent allowed one (desktop apps). */
  inspection: DesktopInspection | null;
  modelCount: number;
}

export interface ProviderRecord {
  providerId: string;
  name: string;
  kind: "hosted" | "local-runtime" | "app-provider";
  /** A key is in the vault, or it needs none (a local server). */
  configured: boolean;
  auth: ProviderAuth;
  baseUrl: string | null;
  /** Only local servers are asked (a localhost GET); hosted providers are not contacted here. */
  reachable: boolean | null;
  modelCount: number;
  /** The applications whose own listing names this provider. */
  exposedBy: string[];
}

export interface ModelExposure {
  /** Stable: application/provider/model. */
  id: string;
  application: string;
  provider: string | null;
  modelId: string;
  /** Only what the id itself spells out (a date or vN); null otherwise. */
  version: string | null;
  /** Only a suffix the id spells out (`:free`, `-thinking`, an Ollama tag); null otherwise. */
  variant: string | null;
  reasoningLevels: string[];
  contextWindow: number | null;
  outputLimit: number | null;
  toolCalling: boolean | null;
  /** True for a model of a coding agent; null for anything else (no per-model coding flag exists in any listing). */
  coding: boolean | null;
  /** The app reports it can search or fetch the web itself (control snapshot); null when unknown. */
  browser: boolean | null;
  providerAuth: ProviderAuth;
  /** The router's resting state for this model or its whole app, observed from real errors. */
  quota: { state: string; until: number; reason: string; scope: "model" | "app" } | null;
  /** Only observed per-minute rests are reported; providers' published limits are not guessed. */
  rateLimit: { until: number; reason: string } | null;
  availability: "available" | "resting" | "needs-sign-in" | "unavailable" | "unknown";
  connectionMethod: string | null;
  selectable: boolean;
  /** Why it is or is not selectable, in one clause. */
  selectableBasis: string;
  usable: boolean | null;
  access: "free" | "login" | "paid" | "unknown" | null;
  /** Where the row came from: the app's listing, its cache, its config, the model pool, the desktop picker, a local server, the provider settings. */
  sources: string[];
}

export interface ProviderIntegration {
  id: string;
  name: string;
  /** A key is in the vault (or the provider is keyless). */
  configured: boolean;
  keyless: boolean;
  baseUrl: string | null;
  /** Models the provider settings or catalog declare; nothing is fetched. */
  models: Array<{ id: string; contextWindow: number | null; outputLimit: number | null; tools: boolean | null; reasoning: boolean | null }>;
}

export interface ExposureInputs {
  report: InventoryReport;
  /** The app scan (desktop-scan.ts), for installed state and connectability. */
  scan: Array<{ id: string; name: string; kind: string; path: string | null; reasonCode: string; status: string; transport: string | null; connectability?: Connectability; connectabilityNote?: string; cli?: { id: string } }>;
  /** Every model the pool lists, with its test state. */
  pool: Array<{ agentId: string; modelId: string; label: string; access: "free" | "login" | "paid" | "unknown"; contextWindow: number | null; tools: boolean | null; reasoning: boolean | null; gone: boolean; state: string; reason: string }>;
  /** Desktop app views (router/desktop): models read from the picker, connectability, inspection. */
  desktop: Array<{ id: string; name: string; installed: boolean | null; connectability: Connectability; inspection: DesktopInspection | null; hasModelPicker: boolean; models: Array<{ id: string; label: string; usable: boolean; effortLevels?: string[] }> | null; ready: boolean }>;
  providers: ProviderIntegration[];
  resting: Array<{ key: string; until: number; reason: string; state?: string }>;
  /** Whether an app's own control lets a model be chosen, and how it knows. Absent: not selectable. */
  selection?: (appId: string) => { supported: boolean; basis: string };
  /** The app's capabilities from its control snapshot, or null. */
  capabilities?: (appId: string) => AppCapabilities | null;
  /** Ids of CLI coding agents (the app catalog). */
  codingAgents?: Set<string>;
  now?: number;
}

const DATE = /(?:^|[-_@.])((?:19|20)\d{2}-?\d{2}-?\d{2})(?:$|[-_.:])/;
const VERSION = /(?:^|[-_/])v(\d+(?:\.\d+){0,2})(?:$|[-_:])/i;
const VARIANT = /:([A-Za-z0-9._-]+)$|[-_](thinking|preview|instruct|latest|free|mini|nano|turbo|lite|flash|pro|max)$/i;

/** What the id itself spells out; never anything else. */
export function nameParts(modelId: string): { version: string | null; variant: string | null } {
  const bare = modelId.replace(/^.*\//, "");
  const v = DATE.exec(bare)?.[1] ?? VERSION.exec(bare)?.[1] ?? null;
  const t = VARIANT.exec(bare);
  return { version: v, variant: t === null ? null : (t[1] ?? t[2] ?? null) };
}

export interface Exposure {
  generatedAt: number;
  applications: ApplicationRecord[];
  providers: ProviderRecord[];
  models: ModelExposure[];
  summary: { applications: number; unconnectable: number; providers: number; models: number; selectable: number; availableNow: number };
}

export function buildExposure(i: ExposureInputs): Exposure {
  const now = i.now ?? Date.now();
  const profiles = new Map<string, AppProfile>(i.report.apps.map((a) => [a.appId, a]));
  const desktops = new Map(i.desktop.map((d) => [d.id, d]));
  const selection = i.selection ?? (() => ({ supported: false, basis: "no selection check was given" }));
  const apps = new Map<string, ApplicationRecord>();

  // ---- applications ----
  for (const s of i.scan) {
    const id = s.cli?.id ?? s.id;
    const profile = profiles.get(id);
    const d = desktops.get(s.id);
    const kind: ApplicationKind = s.kind === "cli" ? "cli" : /code|studio|ide/i.test(s.name) && s.kind === "gui" ? "ide" : "desktop";
    const conn: Connectability = d !== undefined && d.connectability !== "NEEDS_CONSENT" && d.connectability !== "UNKNOWN" ? d.connectability : (s.connectability ?? "UNKNOWN");
    apps.set(id, {
      appId: id, name: s.name, kind, installed: s.reasonCode !== "NOT_INSTALLED_BUT_REFERENCED", path: s.path, version: profile?.version ?? null,
      connectability: conn, connectabilityNote: d?.inspection?.reason ?? s.connectabilityNote ?? "",
      connectionMethod: conn === "CONNECTED" || conn === "CONNECTABLE" ? (d?.ready === true ? "DESKTOP" : s.transport) : null,
      modelSelection: selection(id), effortLevels: profile?.effortLevels ?? [], inspection: d?.inspection ?? null, modelCount: 0,
    });
  }
  for (const rt of i.report.runtimes) {
    if (apps.has(rt.id)) continue;
    apps.set(rt.id, { appId: rt.id, name: rt.name, kind: "runtime", installed: true, path: null, version: null, connectability: rt.running ? "CONNECTED" : "UNCONNECTABLE", connectabilityNote: rt.running ? "Its server answered at " + rt.url + "." : "Nothing answered at " + rt.url + (rt.error !== undefined ? " (" + rt.error + ")." : "."), connectionMethod: rt.running ? "LOCAL-HTTP" : null, modelSelection: { supported: rt.running, basis: "each request carries the model id" }, effortLevels: [], inspection: null, modelCount: rt.modelCount });
  }
  if (i.report.openclaw !== undefined) {
    const g = i.report.openclaw;
    apps.set("openclaw-gateway", { appId: "openclaw-gateway", name: "OpenClaw Gateway", kind: "gateway", installed: true, path: null, version: null, connectability: g.reachable ? "CONNECTED" : "UNCONNECTABLE", connectabilityNote: g.reachable ? g.targets.length + " agent target(s)." : g.error ?? "not reachable", connectionMethod: g.reachable ? "OFFICIAL-API" : null, modelSelection: { supported: false, basis: "the Gateway picks the model behind each target" }, effortLevels: [], inspection: null, modelCount: g.targets.length });
  }
  if (i.providers.some((p) => p.configured && p.models.length > 0)) {
    apps.set("direct-api", { appId: "direct-api", name: "Harness-Studio direct provider API", kind: "direct-api", installed: true, path: null, version: null, connectability: "CONNECTED", connectabilityNote: "Provider keys in the vault: the harness calls those providers' official APIs itself.", connectionMethod: "OFFICIAL-API", modelSelection: { supported: true, basis: "each API request carries the model id" }, effortLevels: [], inspection: null, modelCount: 0 });
  }

  // ---- models ----
  const rows = new Map<string, ModelExposure>();
  const upsert = (appId: string, provider: string | null, modelId: string, source: string): ModelExposure => {
    // The same app listing the same id twice (a pool entry and the app's own list) is one row.
    const existing = [...rows.values()].find((r) => r.application === appId && r.modelId === modelId && (provider === null || r.provider === null || r.provider === provider));
    if (existing !== undefined) {
      if (existing.provider === null && provider !== null) existing.provider = provider;
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return existing;
    }
    const parts = nameParts(modelId);
    const row: ModelExposure = {
      id: appId + "/" + (provider ?? "-") + "/" + modelId, application: appId, provider, modelId, version: parts.version, variant: parts.variant, reasoningLevels: [], contextWindow: null, outputLimit: null,
      toolCalling: null, coding: null, browser: null, providerAuth: "unknown", quota: null, rateLimit: null, availability: "unknown", connectionMethod: apps.get(appId)?.connectionMethod ?? null,
      selectable: false, selectableBasis: "", usable: null, access: null, sources: [source],
    };
    rows.set(row.id, row);
    return row;
  };

  for (const p of i.report.apps) {
    if (!p.installed) continue;
    for (const m of p.models) {
      const r = upsert(p.appId, m.provider, m.id, m.source === "cli" ? "app listing" : m.source === "cache" ? "app cache" : m.source === "cli-help" ? "app help" : "app config");
      if ((m.efforts ?? []).length > 0) r.reasoningLevels = m.efforts!;
      else if (r.reasoningLevels.length === 0) r.reasoningLevels = p.effortLevels;
      if (m.contextWindow != null) r.contextWindow = m.contextWindow;
    }
  }
  for (const m of i.pool) {
    if (m.gone) continue;
    const r = upsert(m.agentId, null, m.modelId, "model pool");
    r.usable = m.state !== "failed" && m.state !== "excluded";
    r.access = m.access;
    if (m.contextWindow != null) r.contextWindow = r.contextWindow ?? m.contextWindow;
    if (m.tools !== null) r.toolCalling = m.tools;
    if (!r.usable) r.selectableBasis = "the pool marks it " + m.state + (m.reason !== "" ? " (" + m.reason.slice(0, 80) + ")" : "");
  }
  for (const d of i.desktop) {
    for (const m of d.models ?? []) {
      const r = upsert(d.id, null, m.id, "desktop picker");
      r.usable = m.usable;
      if ((m.effortLevels ?? []).length > 0) r.reasoningLevels = m.effortLevels!;
    }
  }
  for (const m of i.report.models) {
    if (m.source !== "local-runtime" || m.purpose !== "chat") continue;
    const r = upsert(m.owner, m.owner, m.modelId, "local server");
    r.usable = m.access === "ready";
    r.access = "free";
    if (m.contextWindow != null) r.contextWindow = m.contextWindow;
    if (m.toolCalling !== null) r.toolCalling = m.toolCalling;
    r.providerAuth = m.access === "needs-login" ? "needs-sign-in" : "none-needed";
  }
  for (const p of i.providers) {
    if (!p.configured) continue;
    for (const m of p.models) {
      const r = upsert("direct-api", p.id, m.id, "provider settings");
      r.usable = true;
      if (m.contextWindow != null) r.contextWindow = m.contextWindow;
      if (m.outputLimit != null && m.outputLimit > 0) r.outputLimit = m.outputLimit;
      if (m.tools !== null) r.toolCalling = m.tools;
      r.providerAuth = p.keyless ? "none-needed" : "key-in-vault";
      r.access = r.access ?? "unknown";
    }
  }

  // ---- per-row facts that depend on the application ----
  const perApp = new Map<string, number>();
  for (const r of rows.values()) perApp.set(r.application, (perApp.get(r.application) ?? 0) + 1);
  for (const r of rows.values()) {
    const app = apps.get(r.application);
    const sel = app?.modelSelection ?? { supported: false, basis: "the application is not known" };
    const caps = i.capabilities?.(r.application) ?? null;
    if (caps !== null) r.browser = caps.web;
    if (i.codingAgents?.has(r.application) === true) r.coding = true;
    const modelRest = i.resting.find((x) => x.key === r.application + "/" + r.modelId || (r.provider !== null && x.key === r.provider + "/" + r.modelId));
    const appRest = i.resting.find((x) => x.key === r.application + "/*" || (r.provider !== null && x.key === r.provider + "/*"));
    const rest = modelRest ?? appRest;
    const resting = rest !== undefined && rest.until > now;
    if (rest !== undefined && resting) {
      r.quota = { state: rest.state ?? "unavailable", until: rest.until, reason: rest.reason, scope: modelRest !== undefined ? "model" : "app" };
      if (rest.state === "RATE_LIMITED") r.rateLimit = { until: rest.until, reason: rest.reason };
    }
    if (r.providerAuth === "unknown" && app !== undefined) {
      if (resting && rest?.state === "AUTH") r.providerAuth = "needs-sign-in";
      else if ((app.kind === "cli" || app.kind === "desktop" || app.kind === "ide") && app.connectability === "CONNECTED") r.providerAuth = "app-login";
    }
    if (resting) r.availability = rest?.state === "AUTH" ? "needs-sign-in" : "resting";
    else if (r.usable === false || app?.connectability === "UNCONNECTABLE") r.availability = "unavailable";
    else if (app === undefined || app.connectability !== "CONNECTED" && app.connectability !== "CONNECTABLE") r.availability = "unknown";
    else r.availability = "available";
    // Selectable: the app really supports choosing, can be reached, and lists the model as usable.
    if (r.usable === false) r.selectable = false;
    else if (!sel.supported) { r.selectable = false; r.selectableBasis = "not selectable: " + sel.basis; }
    else if (app === undefined || app.connectability === "UNCONNECTABLE") { r.selectable = false; r.selectableBasis = "not selectable: the application cannot be reached"; }
    else { r.selectable = true; r.selectableBasis = sel.basis; }
  }
  for (const [id, n] of perApp) {
    const a = apps.get(id);
    if (a !== undefined) a.modelCount = Math.max(a.modelCount, n);
  }

  // ---- providers ----
  const providers = new Map<string, ProviderRecord>();
  for (const p of i.providers) {
    providers.set(p.id, { providerId: p.id, name: p.name, kind: "hosted", configured: p.configured, auth: p.keyless ? "none-needed" : p.configured ? "key-in-vault" : "needs-key", baseUrl: p.baseUrl, reachable: null, modelCount: p.models.length, exposedBy: p.configured && p.models.length > 0 ? ["direct-api"] : [] });
  }
  for (const rt of i.report.runtimes) {
    providers.set(rt.id, { providerId: rt.id, name: rt.name, kind: "local-runtime", configured: rt.running, auth: "none-needed", baseUrl: rt.url, reachable: rt.running, modelCount: rt.modelCount, exposedBy: rt.running ? [rt.id] : [] });
  }
  for (const p of i.report.apps) {
    for (const id of p.providers.filter((x) => !/.auth$/.test(x))) {
      const rec = providers.get(id) ?? { providerId: id, name: id, kind: "app-provider" as const, configured: false, auth: "unknown" as ProviderAuth, baseUrl: null, reachable: null, modelCount: p.models.filter((m) => m.provider === id).length, exposedBy: [] };
      if (!rec.exposedBy.includes(p.appId)) rec.exposedBy.push(p.appId);
      providers.set(id, rec);
    }
  }
  const models = [...rows.values()].sort((a, b) => a.application.localeCompare(b.application) || (a.provider ?? "").localeCompare(b.provider ?? "") || a.modelId.localeCompare(b.modelId));
  const applications = [...apps.values()].sort((a, b) => a.appId.localeCompare(b.appId));
  return {
    generatedAt: now, applications, providers: [...providers.values()].sort((a, b) => a.providerId.localeCompare(b.providerId)), models,
    summary: { applications: applications.length, unconnectable: applications.filter((a) => a.connectability === "UNCONNECTABLE").length, providers: providers.size, models: models.length, selectable: models.filter((m) => m.selectable).length, availableNow: models.filter((m) => m.availability === "available").length },
  };
}
