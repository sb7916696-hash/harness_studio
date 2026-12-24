/**
 * Router candidates from real data: the inventory's per-app profiles, local runtimes and Gateway targets,
 * joined with what the router knows right now (resting models, time windows, the model pool's tiers and
 * the ways in an installed agent has). Every field of a candidate is read from one of those, none is a
 * constant:
 *
 *  - state: "connected", or the availability state of an app-wide rest (`<app>/*`: quota_exhausted,
 *    rate_limited, busy, billing_required, auth → needs_login), or "not_installed" / "no_models";
 *  - via:   the best way in the agent actually has (cli_acp, cli_headless, mcp_server), local_http for a
 *    running local runtime, gateway for an OpenClaw target;
 *  - tier:  the strongest tier among the app's usable pool models (model-pool.ts tierOf), or the tier of the
 *    best local model by name; null when nothing is known (such a candidate is not routable);
 *  - win:   minutes left in the app's time window (window-scheduler.ts windowStatus); 0 = used up; absent =
 *    no window or an unknown length (never read as unlimited).
 *
 * `toWireCandidates` keeps only the routable ones in the shape openclaw/policy.ts expects (WireCandidate).
 */
import type { PoolModel, Tier } from "../model-pool.js";
import { tierOf } from "../model-pool.js";
import { waysFor } from "../router/transports.js";
import type { FoundCliAgent } from "../agents.js";
import { levelResolver, levelToWire, strongestLevel, type Level } from "../router/levels.js";
import { windowStatus, type WindowState } from "../router/window-scheduler.js";
import { chooseWay, type WayChoice, type WayId, type WayState } from "../router/connection-ease.js";
import { APP_REGISTRY } from "../desktop-scan.js";
import type { AppProfile, InventoryReport } from "./types.js";

export interface RouterCandidate {
  /** When one product has several ways in (CLI and desktop), the way the router chose and why (router/connection-ease.ts). Additive. */
  way?: WayId;
  wayReason?: string;
  waysConsidered?: WayChoice["considered"];
  app: string;
  appName: string;
  state: string;
  via: string | null;
  /** What the trained brain sees: the level mapped down to strong | balanced | fast. */
  tier: Tier | null;
  /** The harness-side five-level classification (router/levels.ts) of the app's strongest usable model; null when nothing is known. */
  level: Level | null;
  /** How the level was reached: a manual override, a benchmark score, or an estimate from catalog data (never above HIGH). */
  levelBasis?: "override" | "benchmark" | "estimate";
  /** Minutes left in a time window; 0 = used up; absent = no (or unknown) window. */
  win?: number;
  local?: boolean;
  paid?: boolean;
  rest?: boolean;
  rest_min?: number;
  /** Why the app is resting, in the router's own words. */
  restReason?: string;
  source: "app" | "local-runtime" | "openclaw-gateway";
  providers: string[];
  modelCount: number;
  usableModels: number;
  effortLevels: string[];
  routable: boolean;
}

/** What the candidates need of the router: structural, so tests give plain functions. */
export interface CandidateDeps {
  now?: () => number;
  installed: () => Promise<FoundCliAgent[]>;
  resting: () => Array<{ key: string; until: number; reason: string; state?: string }>;
  windowState: (agentId: string) => WindowState | undefined;
  poolAgents: () => Array<{ agentId: string; name: string }>;
  poolModels: (agentId: string) => Array<Pick<PoolModel, "modelId" | "tier"> & Partial<Pick<PoolModel, "key" | "contextWindow" | "access">>>;
  /** Agents connected as MCP workers right now. */
  workers?: () => Set<string>;
  /** Desktop apps the user allowed and connected (router/desktop): offered as `desktop` candidates. */
  desktop?: () => Array<{ id: string; name: string; way?: "electron-cdp" | "uia" }>;
  /**
   * CLIs the user added by command (Connections.userAdded()): they have no scanned install and no pool models, so they are listed from
   * their connection. Their model is unknown, so they are never routable (an unknown tier is not read as strong): the state says what is
   * missing ("no_models" once connected, "needs_login", "quota_exhausted", else "no_way_in").
   */
  userAdded?: () => Array<{ id: string; name: string; state: string; transport: string | null }>;
  /** The state of an agent's real connection (router/connect.ts), so that "no models" never hides a missing sign-in or a used-up quota. */
  connection?: (agentId: string) => string | undefined;
  /** The CLI agent id a desktop app is the same product as (the registry's `cli` link); absent: the registry is read. */
  cliOfDesktop?: (desktopId: string) => string | null;
}

/** A connection's state in the words of this list; null when it says nothing better. */
function stateOfConnection(state: string | undefined): string | null {
  switch (state) {
    case "needs sign-in":
    case "not signed in":
    case "uses an API key":
      return "needs_login";
    case "quota exhausted":
      return "quota_exhausted";
    case "rate limited":
      return "rate_limited";
    case "busy":
      return "busy";
    case "no way found":
    case "interactive only":
      return "no_way_in";
    default:
      return null;
  }
}

const VIA_WAY: Record<string, WayId> = { cli_acp: "acp", cli_headless: "cli-headless", local_http: "official-api" };

const VIA: Record<string, string> = { acp: "cli_acp", headless: "cli_headless", worker: "mcp_server" };
const STATE_OF: Record<string, string> = { AUTH: "needs_login", QUOTA_EXHAUSTED: "quota_exhausted", RATE_LIMITED: "rate_limited", BUSY: "busy", BILLING_REQUIRED: "billing_required" };

/** The strongest level among models, with how it was reached. The wire tier is derived from it, never the reverse. */
function bestLevel(models: Array<{ key?: string | undefined; modelId: string; tier: Tier; contextWindow?: number | null | undefined; local?: boolean; free?: boolean }>): { level: Level; tier: Tier; basis: "override" | "benchmark" | "estimate" } | null {
  const rs = models.map((m) => levelResolver.resolve({ ...(m.key !== undefined ? { key: m.key } : {}), modelId: m.modelId, legacyTier: m.tier, contextWindow: m.contextWindow ?? null, ...(m.local !== undefined ? { local: m.local } : {}), ...(m.free !== undefined ? { free: m.free } : {}) }));
  const level = strongestLevel(rs.map((r) => r.level));
  if (level === null) return null;
  return { level, tier: levelToWire(level), basis: rs.find((r) => r.level === level)!.basis };
}

export async function buildCandidates(report: InventoryReport, deps: CandidateDeps): Promise<RouterCandidate[]> {
  const now = (deps.now ?? Date.now)();
  const installed = new Map((await deps.installed()).map((a) => [a.id, a]));
  const workers = deps.workers?.() ?? new Set<string>();
  const profiles = new Map<string, AppProfile>(report.apps.map((a) => [a.appId, a]));
  const rests = deps.resting();
  const names = new Map(deps.poolAgents().map((a) => [a.agentId, a.name]));
  const ids = [...new Set([...installed.keys(), ...names.keys(), ...workers])];
  const out: RouterCandidate[] = [];

  for (const id of ids) {
    const agent = installed.get(id);
    const profile = profiles.get(id);
    const models = deps.poolModels(id);
    const ways = waysFor(agent, workers.has(id));
    const rest = rests.find((r) => r.key === id + "/*");
    const w = deps.windowState(id);
    const left = w === undefined ? null : windowStatus(w, now).remainingMs;
    const best = bestLevel(models);
    const tier = best?.tier ?? null;
    let state: string;
    if (rest !== undefined) state = rest.state !== undefined ? (STATE_OF[rest.state] ?? "unavailable") : "unavailable";
    else if (agent === undefined && !workers.has(id)) state = "not_installed";
    else if (ways.length === 0) state = "no_way_in";
    else if (models.length === 0) state = stateOfConnection(deps.connection?.(id)) ?? "no_models";
    else state = "connected";
    const c: RouterCandidate = {
      app: id,
      appName: agent?.name ?? profile?.appName ?? names.get(id) ?? id,
      state,
      via: ways[0] !== undefined ? VIA[ways[0]]! : null,
      tier,
      level: best?.level ?? null,
      ...(best !== null ? { levelBasis: best.basis } : {}),
      source: "app",
      providers: profile?.providers ?? [],
      modelCount: profile?.modelCount ?? 0,
      usableModels: models.length,
      effortLevels: profile?.effortLevels ?? [],
      routable: false,
    };
    if (left !== null) c.win = Math.max(0, Math.ceil(left / 60_000));
    if (rest !== undefined) { c.rest = true; c.rest_min = Math.max(0, Math.ceil((rest.until - now) / 60_000)); c.restReason = rest.reason; }
    c.routable = state === "connected" && c.via !== null && c.tier !== null;
    out.push(c);
  }

  const USER_VIA: Record<string, string> = { "CLI-ACP": "cli_acp", "CLI-HEADLESS": "cli_headless", "LOCAL-HTTP": "local_http", "MCP-SERVER": "mcp_server", PTY: "pty" };
  for (const u of deps.userAdded?.() ?? []) {
    if (ids.includes(u.id)) continue;
    const state = u.state === "connected" ? "no_models" : u.state === "needs sign-in" || u.state === "not signed in" ? "needs_login" : u.state === "quota exhausted" ? "quota_exhausted" : "no_way_in";
    out.push({ app: u.id, appName: u.name, state, via: u.transport !== null ? (USER_VIA[u.transport] ?? null) : null, tier: null, level: null, source: "app", providers: [], modelCount: 0, usableModels: 0, effortLevels: [], routable: false });
  }

  // Chatbots and desktop apps driven through their windows: only those allowed and connected. Their model is whatever the app is set to.
  for (const d of deps.desktop?.() ?? []) {
    const lv = levelResolver.resolve({ key: d.id + "/chat", modelId: d.id + "-desktop", legacyTier: "balanced" });
    const rest = rests.find((r) => r.key === d.id + "/chat" || r.key === d.id + "/*");
    out.push({
      app: d.id, appName: d.name, state: rest !== undefined ? "unavailable" : "connected", via: "desktop", tier: levelToWire(lv.level), level: lv.level, levelBasis: lv.basis, source: "app",
      providers: [], modelCount: 0, usableModels: 1, effortLevels: [], ...(rest !== undefined ? { rest: true, rest_min: Math.max(0, Math.ceil((rest.until - now) / 60_000)), restReason: rest.reason } : {}), routable: rest === undefined,
    });
  }

  // One product, one row (owner decision B): a desktop app that is the same product as a CLI agent is folded into ONE row with the
  // easiest working way (official API/ACP > headless CLI > PTY > Electron DevTools > UI Automation); a way that failed falls down the list.
  const cliOf = deps.cliOfDesktop ?? ((id: string) => APP_REGISTRY.find((a) => a.id === id)?.cli ?? null);
  const dropped = new Set<RouterCandidate>();
  for (const d of deps.desktop?.() ?? []) {
    const cliId = cliOf(d.id);
    const di = cliId === null ? -1 : out.findIndex((c) => c.app === cliId && c.source === "app");
    const dIdx = out.findIndex((c) => c.app === d.id);
    if (di < 0 || dIdx < 0 || dropped.has(out[di]!) || dropped.has(out[dIdx]!)) continue;
    const cli = out[di]!;
    const deskWay: WayId = d.way ?? "uia";
    const states: WayState[] = [
      ...(cli.via !== null && VIA_WAY[cli.via] !== undefined ? [{ way: VIA_WAY[cli.via]!, present: true, connected: cli.routable ? true : false, via: cli.app, ...(cli.routable ? {} : { note: cli.state }) } as WayState] : [{ way: "cli-headless" as WayId, present: false, connected: null, via: cli.app } as WayState]),
      { way: deskWay, present: true, connected: true, via: d.id },
    ];
    const choice = chooseWay(states);
    const keep = choice.chosen === deskWay ? dIdx : di;
    const drop = keep === di ? dIdx : di;
    const row = out[keep]!;
    row.way = choice.chosen ?? deskWay;
    row.wayReason = choice.reason;
    row.waysConsidered = choice.considered;
    dropped.add(out[drop]!);
  }
  for (let i = out.length - 1; i >= 0; i--) if (dropped.has(out[i]!)) out.splice(i, 1);

  // Local runtimes that answer right now: served models run over local HTTP, free and local.
  for (const rt of report.runtimes) {
    if (!rt.running) continue;
    const served = report.models.filter((m) => m.source === "local-runtime" && m.owner === rt.id && m.access === "ready" && m.purpose === "chat");
    const best = bestLevel(served.map((m) => ({ modelId: m.modelId, tier: tierOf(m.modelId, m.name), local: true, free: true })));
    const tier = best?.tier ?? null;
    out.push({
      app: rt.id, appName: rt.name, state: "connected", via: "local_http", tier, level: best?.level ?? null, ...(best !== null ? { levelBasis: best.basis } : {}), local: true, paid: false, source: "local-runtime",
      providers: [rt.id], modelCount: rt.modelCount, usableModels: served.length, effortLevels: [], routable: tier !== null && served.length > 0,
    });
  }

  // OpenClaw Gateway agent targets, only when a Gateway is configured and answered. Their tier is not stated by the Gateway.
  if (report.openclaw?.reachable === true) {
    for (const t of report.openclaw.targets) {
      out.push({ app: t.id, appName: "OpenClaw " + (t.agentId ?? t.kind), state: "connected", via: "gateway", tier: null, level: null, source: "openclaw-gateway", providers: [], modelCount: 0, usableModels: 0, effortLevels: [], routable: false });
    }
  }
  return out;
}

/** The routable candidates in the policy's wire shape (openclaw/policy.ts WireCandidate). */
export function toWireCandidates(cs: RouterCandidate[]): Array<{ app: string; state: string; via: string; tier: Tier; local?: boolean; paid?: boolean; rest?: boolean; rest_min?: number; win?: number }> {
  return cs.filter((c) => c.routable && c.via !== null && c.tier !== null).map((c) => ({
    app: c.app, state: c.state, via: c.via!, tier: c.tier!,
    ...(c.local !== undefined ? { local: c.local } : {}), ...(c.paid !== undefined ? { paid: c.paid } : {}),
    ...(c.rest === true ? { rest: true, rest_min: c.rest_min ?? 0 } : {}), ...(c.win !== undefined ? { win: c.win } : {}),
  }));
}
