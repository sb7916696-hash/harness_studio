/**
 * Autopilot: Harness-Studio keeps itself wired by itself (docs/engineering/AUTOPILOT.md). Everything it needs from the rest of the
 * server comes in through `AutopilotDeps`, so a whole run can be driven with fakes (tests) or in dry-run (scripts/autopilot_check.ts).
 */
import type { Level } from "../router/levels.js";
import type { Exposure } from "../inventory/exposure.js";

export type StepId = "scan" | "inventory" | "benchmarks" | "levels" | "cli-wiring" | "desktop-wiring" | "brain" | "report";
export const STEP_ORDER: readonly StepId[] = ["scan", "inventory", "benchmarks", "levels", "cli-wiring", "desktop-wiring", "brain", "report"];

export interface StepResult {
  step: StepId;
  status: "ok" | "skipped" | "failed";
  durationMs: number;
  /** One plain line. */
  summary: string;
  details: Record<string, unknown>;
}

export type Trigger = "startup" | "schedule" | "manual" | "no-candidate";

/** An installed AI app as the scan saw it (only what the autopilot needs). */
export interface ScannedApp {
  id: string;
  name: string;
  /** The app has a command-line agent Harness-Studio can wire. */
  cli: boolean;
  /** The app has a window Harness-Studio could drive (only ever after consent). */
  desktop: boolean;
  installed: boolean;
  /** Whether a control interface works (desktop-scan.ts Connectability); absent from older callers. */
  connectability?: string;
  connectabilityNote?: string;
}

export interface CliAgentRef {
  id: string;
  name: string;
  ready: boolean;
  version: string;
}

export interface ScanOutput {
  apps: ScannedApp[];
  agents: CliAgentRef[];
}

/** One app's models and effort options, read from the app itself. */
export interface InventoryApp {
  appId: string;
  appName: string;
  models: Array<{ id: string; efforts: string[] }>;
  efforts: string[];
}

export interface BenchmarkRefreshOutput {
  refreshed: string[];
  errors: Record<string, string>;
  skipped: boolean;
}

export interface LevelOutput {
  level: Level;
  basis: "override" | "benchmark" | "estimate";
  unmeasured: boolean;
}

export interface DesktopAppRow {
  id: string;
  name: string;
  installed: boolean | null;
  running: boolean;
  /** The per-app switch in the desktop panel. */
  allowed: boolean;
  /** Already connected and calibrated. */
  ready: boolean;
}

/** The narrow view of router/desktop the autopilot uses. */
export interface DesktopService {
  list(): DesktopAppRow[] | Promise<DesktopAppRow[]>;
  /** Read-only look at an allowed app window (no typing, no click): null when consent or the per-app switch says no. Absent: not available. */
  inspect?(appId: string, signal?: AbortSignal): Promise<{ connectability: string; reason: string; authState: string } | null>;
  connect(appId: string, signal?: AbortSignal): Promise<{ ok: boolean; reason: string }>;
}

export interface ConnectionRow {
  agentId: string;
  name: string;
  state: string;
  /** Waiting for the user's account, not broken (a state, never a failure). */
  blocked?: "needs-login" | "needs-payment";
  /** The connector layer's plan explanation and one line per way. */
  explain?: string[];
  note?: string;
}

export interface BrainOutput {
  enabled: boolean;
  healthy: boolean | null;
  note: string;
}

export interface AutopilotDeps {
  now(): number;
  log(level: "info" | "warn" | "error", message: string): void;
  stateFile: string | null;
  scanApps(): Promise<ScanOutput>;
  inventory(): Promise<InventoryApp[]>;
  benchmarks: {
    /** When the last refresh was attempted (any outcome), or null. */
    lastAttemptAt(): number | null;
    /** True when the last attempt fetched nothing at all (no network): it is tried again soon, not a day later. */
    lastAttemptFailed?(): boolean;
    /** True when the benchmark data matches this model. */
    hasScore(modelId: string): boolean;
    refresh(signal: AbortSignal): Promise<BenchmarkRefreshOutput>;
  };
  level(key: string, modelId: string): LevelOutput;
  connections: {
    view(): ConnectionRow[];
    connect(agent: CliAgentRef): Promise<unknown>;
  };
  /** null: the desktop driver is not available in this build. */
  desktop: DesktopService | null;
  /** Desktop apps are connected only by a run the user started; otherwise when a prompt needs one. */
  desktopOnDemand?: boolean;
  desktopConsent(): boolean;
  brain(): Promise<BrainOutput>;
  /**
   * Applications, providers and models joined (inventory/exposure.ts). Pure reads of what the other modules hold: no network, no
   * prompt. Absent: the report step skips this part.
   */
  catalog?(): Promise<Exposure>;
  /** Routing candidates as the router would see them now (inventory/candidates.ts). */
  candidates?(): Promise<Array<{ app: string; state: string; routable: boolean; via: string | null }>>;
  /** The router resting list: models and apps set aside after quota, rate limit, billing, auth or busy errors. */
  quota?(): Array<{ key: string; until: number; reason: string; state?: string }>;
  /** Internal benchmark scheduling: the DRY-RUN plan for these CLI agents (what would run, what is skipped and why). It never calls an app. */
  internalBenchPlan?(agentIds: string[]): Promise<Array<{ label: string; cost: string; decision: string; reason: string }>>;
  /** Step time caps; defaults below. */
  timeoutMs?: Partial<Record<StepId, number>>;
  /** Dry run: wiring steps only print what they would do. */
  dryRun?: boolean;
}

export interface NewSince {
  firstRun: boolean;
  apps: Array<{ id: string; name: string }>;
  models: Array<{ key: string; appId: string; modelId: string; level: Level; basis: "measured" | "estimated" | "unmeasured" | "manual" }>;
}

export interface LevelCounts {
  total: number;
  measured: number;
  estimated: number;
  unmeasured: number;
  manual: number;
}

export interface ReportFacts {
  desktopApps: number;
  signInNeeded: Array<{ id: string; name: string }>;
  /** CLIs that need credits or a payment in their own app: a state to show, never a failure (Harness-Studio pays nothing). */
  paymentNeeded?: Array<{ id: string; name: string; note: string }>;
  /** Why each connection is what it is (the connector layer's explanation), for agents that have one. */
  connectionExplain?: Array<{ id: string; name: string; state: string; explain: string[] }>;
  failingSources: Array<{ id: string; failures: number; error: string }>;
  /** Installed apps with no working control interface, and why (UNCONNECTABLE). */
  unconnectable?: Array<{ id: string; name: string; why: string }>;
  /** Applications, providers and models tracked separately: counts only (rows: GET /api/autopilot/catalog). */
  catalog?: Exposure["summary"];
  /** Models or apps the router has set aside now, from real errors. */
  quota?: Array<{ key: string; state: string; until: number; reason: string }>;
  candidates?: { total: number; routable: number; notRoutable: Array<{ app: string; state: string }> };
  /** The planned (never executed) internal benchmark run. */
  internalBench?: { planned: number; wouldRun: number; wouldSkip: number };
}

export interface Report {
  trigger: Trigger;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  steps: StepResult[];
  new: NewSince;
  levels: LevelCounts;
  facts: ReportFacts;
}

export interface KnownApp { firstSeen: number; version: string | null }
export interface KnownModel { firstSeen: number; level: Level | null }

/** The last scan and inventory, kept so a restart does not walk the machine again while they are fresh. */
export interface StoredRunCache {
  scan?: { at: number; out: ScanOutput };
  inventory?: { at: number; out: InventoryApp[] };
}

export interface AutopilotState {
  version: 1;
  lastRunAt: number | null;
  lastReport: Report | null;
  cache?: StoredRunCache;
  apps: Record<string, KnownApp>;
  models: Record<string, KnownModel>;
  /** Per step: when it last succeeded. */
  stepSuccess: Partial<Record<StepId, number>>;
  /** Consecutive failed refreshes per benchmark source. */
  sourceFailures: Record<string, number>;
  /** Desktop apps tried: id -> time of the last attempt (not retried within the hour). */
  desktopAttempts: Record<string, number>;
}

// A full device scan (registry, Start Menu, PATH, running programs, npm global) and the per-app inventory are slow:
// they run once, are kept across restarts, and are read again only when older than this or on an explicit Run Now.
export const SCAN_FRESH_MS = 3 * 3_600_000;
export const INVENTORY_FRESH_MS = 3 * 3_600_000;
export const BENCHMARK_FRESH_MS = 24 * 3_600_000;
export const BENCHMARK_RETRY_MS = 3_600_000;
export const DESKTOP_RETRY_MS = 3_600_000;
/** The steps' own results stay fresh for hours, so a shorter interval only started programs again for nothing. */
export const RUN_INTERVAL_MS = 3 * 3_600_000;
export const STARTUP_DELAY_MS = 20_000;
export const RERUN_MIN_GAP_MS = 5 * 60_000;
export const FAILING_SOURCE_AFTER = 3;
// `report` prepares what the router needs next; on a cold start it classifies every wired CLI agent one after another
// (each may read its --help), which took over 10 s and lost the whole report: give it room.
export const DEFAULT_TIMEOUTS: Record<StepId, number> = { scan: 180_000, inventory: 180_000, benchmarks: 150_000, levels: 30_000, "cli-wiring": 300_000, "desktop-wiring": 300_000, brain: 60_000, report: 60_000 };
