/**
 * Autopilot: THE-VEL keeps itself wired by itself (docs/engineering/AUTOPILOT.md). Everything it needs from the rest of the
 * server comes in through `AutopilotDeps`, so a whole run can be driven with fakes (tests) or in dry-run (scripts/autopilot_check.ts).
 */
import type { Level } from "../router/levels.js";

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
  /** The app has a command-line agent THE-VEL can wire. */
  cli: boolean;
  /** The app has a window THE-VEL could drive (only ever after consent). */
  desktop: boolean;
  installed: boolean;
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
  connect(appId: string, signal?: AbortSignal): Promise<{ ok: boolean; reason: string }>;
}

export interface ConnectionRow {
  agentId: string;
  name: string;
  state: string;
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
  desktopConsent(): boolean;
  brain(): Promise<BrainOutput>;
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
  failingSources: Array<{ id: string; failures: number; error: string }>;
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

export interface AutopilotState {
  version: 1;
  lastRunAt: number | null;
  lastReport: Report | null;
  apps: Record<string, KnownApp>;
  models: Record<string, KnownModel>;
  /** Per step: when it last succeeded. */
  stepSuccess: Partial<Record<StepId, number>>;
  /** Consecutive failed refreshes per benchmark source. */
  sourceFailures: Record<string, number>;
  /** Desktop apps tried: id -> time of the last attempt (not retried within the hour). */
  desktopAttempts: Record<string, number>;
}

export const SCAN_FRESH_MS = 15 * 60_000;
export const INVENTORY_FRESH_MS = 15 * 60_000;
export const BENCHMARK_FRESH_MS = 24 * 3_600_000;
export const BENCHMARK_RETRY_MS = 3_600_000;
export const DESKTOP_RETRY_MS = 3_600_000;
export const RUN_INTERVAL_MS = 15 * 60_000;
export const STARTUP_DELAY_MS = 20_000;
export const RERUN_MIN_GAP_MS = 5 * 60_000;
export const FAILING_SOURCE_AFTER = 3;
export const DEFAULT_TIMEOUTS: Record<StepId, number> = { scan: 180_000, inventory: 180_000, benchmarks: 150_000, levels: 30_000, "cli-wiring": 300_000, "desktop-wiring": 300_000, brain: 60_000, report: 10_000 };
