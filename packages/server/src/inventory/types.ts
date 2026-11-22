/**
 * Device model inventory: one deduplicated report of every model this computer can reach.
 * Read-only. Nothing here reads, stores or prints a secret (see redact.ts).
 */

export type SourceKind = "app-listed" | "local-runtime" | "on-disk-file" | "app-config";
export type AccessState = "ready" | "needs-login" | "runtime-not-running" | "file-only-not-served";
export type FitVerdict = "yes" | "tight" | "no" | "unknown" | "not-applicable";
export type ModelFormat = "gguf" | "safetensors" | "ollama-blob" | "onnx" | "remote" | "other";
export type Purpose = "chat" | "embedding" | "image" | "speech" | "unknown";

export interface InventoryModel {
  /** Stable id: "<owner>/<modelId>". */
  id: string;
  modelId: string;
  name: string;
  source: SourceKind;
  /** Other ways the same model was seen (a served model that is also a file on disk, say). */
  alsoSeen: SourceKind[];
  /** The app or runtime that owns it: ollama, lmstudio, opencode, huggingface, ... */
  owner: string;
  ownerName: string;
  /** Provider id for hosted models (anthropic, openrouter, ...). */
  provider: string | null;
  /** Where it is served from (a localhost URL) or null. Never carries credentials. */
  location: string | null;
  /** The file or folder on disk, when it is on disk. */
  diskPath: string | null;
  /** Identifies the bytes on disk (blob id), so two tags of one Ollama blob count once. */
  blobId: string | null;
  sizeBytes: number | null;
  format: ModelFormat | null;
  quantization: string | null;
  parameterSize: string | null;
  contextWindow: number | null;
  toolCalling: boolean | null;
  vision: boolean | null;
  reasoning: boolean | null;
  purpose: Purpose;
  /** True when the weights are on this computer (served or file); false for hosted models. */
  local: boolean;
  access: AccessState;
  /** One plain sentence: what is needed to use it, or why it is ready. */
  accessNote: string;
  fitsThisMachine: FitVerdict;
  fitNote: string;
  duplicateGroup?: string;
}

export interface MachineFacts {
  platform: string;
  ramTotalBytes: number | null;
  ramFreeBytes: number | null;
  cpuCores: number | null;
  cpuModel: string | null;
  gpus: Array<{ name: string; vramBytes: number | null; source: string }>;
  /** Largest VRAM of any GPU; null when none was detected or its size is unknown. */
  vramBytes: number | null;
  diskFree: Array<{ drive: string; freeBytes: number; totalBytes: number }>;
}

export interface RuntimeStatus {
  id: string;
  name: string;
  url: string;
  running: boolean;
  modelCount: number;
  error?: string;
}

export interface Pick {
  id: string;
  name: string;
  owner: string;
  score: number;
  confidence: "high" | "medium" | "low";
  why: string[];
}

export interface InventorySummary {
  headline: string;
  totals: {
    models: number;
    local: number;
    hosted: number;
    bySource: Record<SourceKind, number>;
    byAccess: Record<AccessState, number>;
    byOwner: Record<string, number>;
    /** Bytes of model files on disk, each blob counted once. */
    diskBytes: number;
  };
  readyNow: Array<{ id: string; name: string; owner: string; local: boolean }>;
  readyNowCount: number;
  /** Grouped by owner and state, so a hundred models behind one login read as one step. */
  needsStep: Array<{ owner: string; ownerName: string; access: AccessState; count: number; step: string; examples: string[] }>;
  filesNoRuntimeServes: Array<{ id: string; name: string; path: string | null; sizeBytes: number | null; suggestion: string }>;
  duplicates: Array<{ group: string; names: string[]; owners: string[]; wastedBytes: number }>;
  bestForCoding: { rules: string[]; picks: Pick[] };
}

/** One model an app lists or is configured with, as read from the app itself. */
export interface AppModelEntry {
  id: string;
  provider: string | null;
  /** Where it was read: the app's own `models` listing, its --help, its config file, or its model cache file. */
  source: "cli" | "cli-help" | "config" | "cache";
  /** Reasoning/effort levels this model supports, when the app says so per model. */
  efforts?: string[];
  contextWindow?: number | null;
}

/** What one installed AI app or CLI supports, read from its own listing, help or config (never a paid call). */
export interface AppProfile {
  appId: string;
  appName: string;
  installed: boolean;
  /** Program path when installed. */
  path: string | null;
  version: string | null;
  /** Providers the app can use: from its listing and its config (ids only). */
  providers: string[];
  models: AppModelEntry[];
  /** Models found before the per-app cap. */
  modelCount: number;
  /** Effort / reasoning levels the app accepts. */
  effortLevels: string[];
  /** Where the levels came from; "documented" means a published list that was not verified against this install. */
  effortSource: "cli-help" | "cache" | "config" | "documented" | null;
  defaultModel: string | null;
  defaultEffort: string | null;
  /** What was read, in words (a command, or a file under ~). */
  read: string[];
  warnings: string[];
}

/** An OpenClaw Gateway agent target (`openclaw`, `openclaw/default`, `openclaw/<agentId>`) from GET /v1/models. */
export interface GatewayTarget {
  id: string;
  kind: "gateway" | "default" | "agent";
  agentId: string | null;
}

/** Present only when a Gateway is configured. */
export interface GatewaySection {
  source: "openclaw-gateway";
  reachable: boolean;
  targets: GatewayTarget[];
  error?: string;
}

export interface InventoryReport {
  generatedAt: number;
  durationMs: number;
  /** True when a stage hit its time or count bound, so the list may be incomplete. */
  partial: boolean;
  machine: MachineFacts;
  runtimes: RuntimeStatus[];
  models: InventoryModel[];
  /** Per-app support: providers, models and effort levels, for each installed app (and apps with a config file). */
  apps: AppProfile[];
  /** OpenClaw Gateway agent targets. Absent when no Gateway is configured. */
  openclaw?: GatewaySection;
  summary: InventorySummary;
  warnings: string[];
  bounds: { runtimeTimeoutMs: number; scanDeadlineMs: number; maxDiskModels: number; maxDepth: number; maxEntriesVisited: number };
}

/** A model an already-discovered app reported (from model-pool): accepted as input, never re-listed here. */
export interface AppModelInput {
  appId: string;
  appName?: string;
  modelId: string;
  label?: string;
  access?: "free" | "login" | "paid" | "unknown";
  contextWindow?: number | null;
  tools?: boolean | null;
  reasoning?: boolean | null;
  /** The pool's own test result, when known. */
  tested?: "ok" | "failed" | null;
  failedReason?: string;
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** What the scan needs of an installed app; the router's installed-agents list has this shape. */
export interface InstalledApp {
  id: string;
  name: string;
  path: string;
}

export interface InventoryOptions {
  /** Installed apps to profile (the route passes the router's list). Absent: only apps with a config file are profiled, nothing is run. */
  installedApps?: InstalledApp[];
  /** Runs a read-only command of an installed app (`<app> models`, `--help`, `--version`; see apps.ts allow-list). Injectable so tests never spawn. */
  appExec?: (file: string, args: string[], timeoutMs: number) => Promise<string | null>;
  /** The Gateway's model list (OpenClawClient.models). Absent: the report has no `openclaw` section. */
  gatewayModels?: () => Promise<Array<{ id: string }>>;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  appModels?: AppModelInput[];
  /** Run a program for GPU facts; injectable so tests never spawn. Return stdout or null. */
  exec?: (file: string, args: string[], timeoutMs: number) => Promise<string | null>;
  platform?: NodeJS.Platform;
  /** Overrides for the machine's memory, for tests. */
  ramBytes?: number;
  freeRamBytes?: number;
  runtimeTimeoutMs?: number;
  scanDeadlineMs?: number;
  /** Limit for one command of an installed app (`--version`, `--help`, a model listing). Agents start slowly: default 25 s. */
  appTimeoutMs?: number;
  maxDiskModels?: number;
  maxDepth?: number;
  maxEntriesVisited?: number;
  /** Extra folders to look for GGUF files in (besides the common ones). */
  extraModelDirs?: string[];
  /** Skip the generic folder walk and GPU probe (tests that only want one source). */
  skip?: Array<"runtimes" | "disk" | "configs" | "machine" | "apps">;
  now?: () => number;
}
