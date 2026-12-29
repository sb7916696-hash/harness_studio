/**
 * Shapes of the routing screens' APIs (OpenClaw brain, device inventory, outcome ledger). They mirror the server modules
 * packages/server/src/openclaw, inventory and outcomes; the server stays the source of truth.
 */

export interface OpenClawSettingsView {
  enabled: boolean;
  baseUrl: string;
  useBrain: boolean;
  useProvider: boolean;
  timeoutMs: number;
  brainAgentId: string;
  allowRemote: boolean;
  providerCost: "paid" | "free";
}

export interface OpenClawStatusView {
  enabled: boolean;
  useBrain: boolean;
  useProvider: boolean;
  baseUrl: string;
  tokenConfigured: boolean;
  health: { ok: boolean; at: number; latencyMs: number; error?: string } | null;
  pluginReachable: boolean | null;
  models: string[];
  lastDecision: { at: number; latencyMs: number; intent: string; level: string; decision: string; reason: string } | null;
  lastError: { at: number; kind: string; message: string } | null;
  decisions: number;
  fallbacks: number;
}

export interface OpenClawView {
  settings: OpenClawSettingsView;
  status: OpenClawStatusView;
}

export interface OpenClawPutBody {
  enabled?: boolean;
  baseUrl?: string;
  useBrain?: boolean;
  useProvider?: boolean;
  timeoutMs?: number;
  brainAgentId?: string;
  allowRemote?: boolean;
  providerCost?: "paid" | "free";
  /** A new token, or null to remove the stored one. */
  token?: string | null;
}

export interface OutcomeView {
  id: string;
  at: number;
  app: string;
  model: string;
  via: string;
  intent: string;
  level: "easy" | "medium" | "hard";
  result: "pass" | "fail";
  outcome: 1 | -1;
  errorClass: string;
  durationMs: number;
}

export interface OutcomesResponse {
  total: number;
  outcomes: OutcomeView[];
}

export interface ReliabilityRowView {
  app: string;
  model: string;
  intent: string;
  level: "easy" | "medium" | "hard";
  passes: number;
  fails: number;
  effectiveN: number;
  score: number;
  confidence: number;
  lastAt: number;
}

export interface ReliabilityResponse {
  reliability: ReliabilityRowView[];
}

export interface RouterCandidateView {
  app: string;
  appName: string;
  state: string;
  via: string | null;
  tier: string | null;
  /** The five-level class, when the server derives one. */
  level?: string | null;
  levelBasis?: string | null;
  win?: number;
  local?: boolean;
  paid?: boolean;
  rest?: boolean;
  rest_min?: number;
  restReason?: string;
  source: "app" | "local-runtime" | "openclaw-gateway";
  providers: string[];
  modelCount: number;
  usableModels: number;
  effortLevels: string[];
  routable: boolean;
}

export interface InventoryCandidatesResponse {
  candidates: RouterCandidateView[];
  wire: unknown[];
}

export interface AppModelEntryView {
  id: string;
  provider?: string | null;
  source?: string;
  effort?: string[];
  efforts?: string[];
  contextWindow?: number | null;
}

export interface AppProfileView {
  appId: string;
  appName: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  providers: string[];
  models: AppModelEntryView[];
  modelCount: number;
  effortLevels: string[];
  effortSource: "cli-help" | "cache" | "config" | "documented" | null;
  defaultModel: string | null;
  defaultEffort: string | null;
  read: string[];
  warnings: string[];
}

export interface InventoryReportView {
  apps?: AppProfileView[];
  openclaw: { reachable: boolean; targets: Array<{ id: string }>; error?: string };
  warnings: string[];
  [key: string]: unknown;
}

/** GET /api/performance: aggregates over the real outcome ledger plus the brain's and the apps' own counters. */
export interface PerfLatency { p50: number; p90: number; p99: number }
export interface PerfGroup {
  count: number;
  pass: number;
  fail: number;
  successRate: number;
  latencyMs: PerfLatency | null;
  timedCount: number;
  errors: Record<string, number>;
}
export interface PerfAppStats extends PerfGroup { app: string; models: Array<PerfGroup & { model: string }> }
export interface PerfBucket { start: number; calls: number; pass: number; successRate: number | null }
export interface PerfQuotaApp {
  appId: string;
  name: string;
  window: null | {
    minutes: number | null; kind: string; confidence: string; phase: string;
    minutesLeft: number | null; usedUp: boolean; startedAt: number | null; expiresAt: number | null; reopensAt: number | null;
  };
  rest: null | { key: string; reason: string; until: number };
}
export interface PerformanceResponse {
  generatedAt: number;
  total: number;
  overall: PerfGroup;
  apps: PerfAppStats[];
  errors: Array<{ errorClass: string; count: number }>;
  hourly: PerfBucket[];
  daily: PerfBucket[];
  tokensPerSecond: null;
  oldestAt: number | null;
  newestAt: number | null;
  brain: {
    enabled: boolean; useBrain: boolean; decisions: number; fallbacks: number; fallbackRate: number | null;
    lastDecision: { at: number; latencyMs: number; intent: string; level: string; decision: string } | null;
    warmUp: { state: string; at: number; latencyMs?: number } | null;
    latencyHistory: "not kept";
  };
  quota: {
    apps: PerfQuotaApp[];
    otherRests: Array<{ key: string; reason: string; until: number }>;
    limits: { allowPaid: boolean; localOnly: boolean; maxTokensPerTask: number | null; maxTokensPerDay: number | null };
    today: { tokens: number; unknownCalls: number };
  };
}

/** GET /api/autopilot (server: autopilot/service.ts AutopilotStatus). */
export interface AutopilotStepView {
  step: "scan" | "inventory" | "benchmarks" | "levels" | "cli-wiring" | "desktop-wiring" | "brain" | "report";
  status: "ok" | "skipped" | "failed";
  durationMs: number;
  summary: string;
  details: Record<string, unknown>;
}

export interface AutopilotNewModelView {
  key: string;
  appId: string;
  modelId: string;
  level: "low" | "medium" | "high" | "max" | "extra";
  basis: "measured" | "estimated" | "unmeasured" | "manual";
}

export interface AutopilotReportView {
  trigger: "startup" | "schedule" | "manual" | "no-candidate";
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  steps: AutopilotStepView[];
  new: { firstRun: boolean; apps: Array<{ id: string; name: string }>; models: AutopilotNewModelView[] };
  levels: { total: number; measured: number; estimated: number; unmeasured: number; manual: number };
}

export interface AutopilotView {
  scheduled: boolean;
  running: boolean;
  desktopConsent: boolean;
  /** Whether a running app that cannot be driven is closed and started again with its developer port. */
  desktopRestart?: boolean;
  intervalMs: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  report: AutopilotReportView | null;
  new: AutopilotReportView["new"] | null;
  waiting: Array<{ kind: "sign-in" | "payment" | "desktop-consent" | "source-failing"; text: string; appId?: string }>;
}

/** GET /api/router/blockers (server router/blockers.ts): what is in the way of an app, and what to do about it. */
export interface BlockerView {
  app: string;
  name: string;
  kind: "computer" | "cli" | "window";
  code: string;
  what: string;
  fix: string;
  said?: string;
  at?: number;
}

/** GET /api/router/desktop (router/desktop on the server): chatbots and desktop apps driven through their windows. */
export type DesktopState = "unsupported" | "not-installed" | "ungranted" | "granted" | "calibrating" | "ready" | "running" | "not-running" | "not-inspectable" | "failed";

export interface DesktopModelView {
  id: string;
  label: string;
  usable: boolean;
  lockedReason?: string;
  selected?: boolean;
  effortLevels?: string[];
  level?: string;
  levelBasis?: string;
}

export interface DesktopAppView {
  id: string;
  name: string;
  exe: string | null;
  installed: boolean | null;
  running: boolean;
  allowed: boolean;
  state: DesktopState;
  statusText: string;
  grantText: string;
  platform: { supported: boolean; reason: string };
  profile: null | { insert: string; send: string; input: string; quietMs: number; calibratedAt: number; verifiedAt: number; appVersion: string | null; newChatShortcut: string | null; hasModelPicker: boolean };
  lastConnect: null | { ok: boolean; status: string; reason: string; at: number; stages: Array<{ stage: string; ok: boolean; detail: string; ms: number }> };
  /** What is in the way of it, and what to do; null while nothing is. */
  blocker?: BlockerView | null;
  busy: boolean;
  models: null | { at: number; models: DesktopModelView[] };
}

export interface DesktopView {
  platform: { ok: boolean; reason?: string };
  consent: boolean;
  consentText: string;
  apps: DesktopAppView[];
  error?: string | null;
}

// ---- Benchmarks (mirror packages/server/src/benchmarks) ----
export interface BenchmarkSourceStatusView {
  id: string;
  label: string;
  kind: string;
  ok: boolean | null;
  error?: string;
  attempts?: number;
  at?: number;
  entries: number;
  publishedAt?: string;
  ageHours?: number;
  metric?: string;
}
export interface BenchmarksResponse {
  status: {
    sources: Array<{ id: string; entries: number; retrievedAt: number; publishedAt?: string; ageHours: number; metric: string; slice: string; sourceUrl: string }>;
    sourceStatus: BenchmarkSourceStatusView[];
    lastAttempt: { ok: boolean; at: number; errors: Record<string, string> } | null;
    nextRefreshAllowedAt: number | null;
  };
  data: unknown;
  prompts: string[];
  run: { dryRunDefault: boolean; defaultMaxCalls: number; hardMaxCalls: number; defaultMaxTokens: number; hardMaxTokens: number };
}
export type BenchmarkCost = "local" | "free" | "paid" | "unknown" | "quota";
export type BenchmarkTarget =
  | { kind: "cli"; agentId: string; model?: string; confirmPaid?: boolean }
  | { kind: "model"; providerId: string; modelId: string; confirmPaid?: boolean };
export interface BenchmarkRunBody {
  targets: BenchmarkTarget[];
  dryRun?: boolean;
  maxCalls?: number;
  maxTokens?: number;
  timeoutMs?: number;
}
export interface BenchmarkPlanRow {
  target: BenchmarkTarget;
  label: string;
  cost: BenchmarkCost;
  decision: "run" | "skip";
  reason: string;
  calls: number;
}
export interface BenchmarkCallResult {
  prompt: string;
  success: boolean;
  sane: boolean;
  latencyMs: number;
  errorClass: string;
  note?: string;
  tokens?: number;
}
export interface BenchmarkTargetResult extends BenchmarkPlanRow {
  results: BenchmarkCallResult[];
  passed: number;
  medianLatencyMs: number | null;
}
export interface BenchmarkRunReport {
  dryRun: boolean;
  prompts: string[];
  limits: { maxCalls: number; maxTokens: number; timeoutMs: number };
  plan: BenchmarkPlanRow[];
  totalCalls: number;
  results: BenchmarkTargetResult[];
}

// ---- Ranking (mirror packages/server/src/router/ranking.ts) ----
export interface RankExplainView {
  level: string;
  levelBasis: "override" | "benchmark" | "estimate";
  levelScore?: number;
  levelSources?: string[];
  fit: number;
  windowMin: number | null;
  rest: { until: number; reason: string; state?: string } | null;
  reliability: number | null;
  cost: string;
  reasons: string[];
}
export interface RankedCandidateView {
  rank: number;
  key: string;
  label: string;
  kind: string;
  score: number;
  tier: string;
  level: string;
  why: string;
  explain: RankExplainView;
}
export interface RankingResponse {
  level: "easy" | "medium" | "hard";
  candidates: RankedCandidateView[];
  leftOut: string;
}
