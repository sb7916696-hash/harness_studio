/**
 * Device model inventory: one scan of every model this computer can reach. Read-only, async,
 * bounded in time (partial results plus warnings, never a hang or a throw).
 * See docs/engineering/DEVICE_MODEL_INVENTORY.md.
 */
import os from "node:os";
import { APP_COMMAND_TIMEOUT_MS, realAppExec, scanApps } from "./apps.js";
import { scanConfigs } from "./configs.js";
import { newDiskContext, scanDisk } from "./disk.js";
import { scanGateway } from "./gateway.js";
import { detectMachine } from "./machine.js";
import { appListed, buildModels, finalise, summarise } from "./report.js";
import { scanRuntimes, type Partial_ } from "./runtimes.js";
import type { AppProfile, FetchLike, GatewaySection, InventoryOptions, InventoryReport, MachineFacts, RuntimeStatus } from "./types.js";

export * from "./types.js";
export { parseGgufHeader } from "./disk.js";
export { scanApps, effortFromHelp } from "./apps.js";
export { buildCandidates, toWireCandidates, type RouterCandidate, type CandidateDeps } from "./candidates.js";
export { scrubString, redactDeep } from "./redact.js";
export { buildExposure, nameParts, type Exposure, type ApplicationRecord, type ProviderRecord, type ModelExposure, type ProviderIntegration, type ExposureInputs } from "./exposure.js";

const realFetch: FetchLike = (url, init) => fetch(url, init as RequestInit) as unknown as ReturnType<FetchLike>;

const EMPTY_MACHINE: MachineFacts = { platform: process.platform, ramTotalBytes: null, ramFreeBytes: null, cpuCores: null, cpuModel: null, gpus: [], vramBytes: null, diskFree: [] };

export async function scanInventory(opts: InventoryOptions = {}): Promise<InventoryReport> {
  const now = opts.now ?? Date.now;
  const started = now();
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const runtimeTimeoutMs = opts.runtimeTimeoutMs ?? 1500;
  const scanDeadlineMs = opts.scanDeadlineMs ?? 45_000;
  const skip = new Set(opts.skip ?? []);
  const warnings: string[] = [];
  const unfinished: string[] = [];

  let machine = EMPTY_MACHINE;
  let runtimes: RuntimeStatus[] = [];
  let runtimeModels: Partial_[] = [];
  let configModels: Partial_[] = [];
  const diskCtx = newDiskContext(opts, home, env, started + scanDeadlineMs - 2000);

  // Memory facts are needed to judge fit, but a slow GPU probe must not hold the rest up.
  const stage = async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (e) {
      warnings.push(name + " could not finish: " + (e as Error).message);
    }
  };
  const machineP = skip.has("machine") ? Promise.resolve() : stage("Machine facts", async () => { machine = await detectMachine(opts, home, (opts.extraModelDirs ?? [])); });
  const runtimeP = skip.has("runtimes") ? Promise.resolve() : stage("Runtime probes", async () => {
    const r = await scanRuntimes(opts.fetch ?? realFetch, runtimeTimeoutMs);
    runtimes = r.runtimes; runtimeModels = r.models; warnings.push(...r.warnings);
  });
  const appSink: AppProfile[] = [];
  let openclaw = undefined as GatewaySection | undefined;
  const appsP = skip.has("apps") ? Promise.resolve() : stage("App discovery", async () => {
    await scanApps({ home, env, installed: opts.installedApps ?? [], exec: opts.appExec ?? realAppExec, timeoutMs: opts.appTimeoutMs ?? APP_COMMAND_TIMEOUT_MS }, appSink);
  });
  const gatewayP = opts.gatewayModels === undefined ? Promise.resolve() : stage("OpenClaw Gateway", async () => { openclaw = await scanGateway(opts.gatewayModels!); });
  const diskP = skip.has("disk") ? Promise.resolve() : stage("Disk scan", async () => { await scanDisk(diskCtx, opts.extraModelDirs ?? []); });
  const all = Promise.all([machineP, runtimeP, diskP, appsP, gatewayP]);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([all.then(() => false), new Promise<boolean>((r) => { timer = setTimeout(() => r(true), scanDeadlineMs); timer.unref(); })]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) { unfinished.push("some scan stages"); warnings.push("The scan stopped at its " + Math.round(scanDeadlineMs / 1000) + " s limit; the report is partial."); diskCtx.hit.time = true; }

  // Config files need to know which runtime ports answered.
  if (!skip.has("configs")) {
    await stage("Config files", async () => {
      const livePorts = new Set(runtimes.filter((r) => r.running).map((r) => Number(new URL(r.url).port)));
      configModels = (await scanConfigs({ home, env, livePorts })).models;
    });
  }

  const models = buildModels({
    runtimeModels, diskModels: [...diskCtx.models], configModels, appModels: appListed(opts.appModels ?? []),
    runtimes, presentRuntimes: diskCtx.presentRuntimes, machine,
  });
  // Whatever finished before the limit: one slow agent never hides the others.
  const apps = [...appSink].sort((a, b) => a.appId.localeCompare(b.appId));
  const summary = summarise(models, machine, runtimes);
  warnings.push(...diskCtx.warnings.filter((w) => !warnings.includes(w)));
  if (machine.vramBytes === null && !skip.has("machine")) warnings.push("GPU memory could not be detected, so models are checked against system RAM only.");
  const report: InventoryReport = {
    generatedAt: now(),
    durationMs: now() - started,
    partial: timedOut || diskCtx.hit.models || diskCtx.hit.entries || diskCtx.hit.time,
    machine, runtimes, models, apps, ...(openclaw !== undefined ? { openclaw } : {}), summary, warnings,
    bounds: { runtimeTimeoutMs, scanDeadlineMs, maxDiskModels: diskCtx.maxModels, maxDepth: diskCtx.maxDepth, maxEntriesVisited: diskCtx.maxEntries },
  };
  return finalise(report);
}

/** Caches the report for a few minutes and shares one scan between simultaneous callers. */
export class InventoryService {
  private cached: InventoryReport | null = null;
  private inflight: Promise<InventoryReport> | null = null;

  constructor(
    private readonly options: () => InventoryOptions | Promise<InventoryOptions> = () => ({}),
    private readonly ttlMs = 5 * 60_000,
    private readonly clock: () => number = Date.now,
  ) {}

  async get(refresh = false): Promise<InventoryReport> {
    const fresh = this.cached !== null && this.clock() - this.cached.generatedAt < this.ttlMs;
    if (!refresh && fresh) return this.cached!;
    // Stale but present: answer at once and refresh in the background.
    if (!refresh && this.cached !== null) {
      const old = this.cached;
      this.refreshNow().catch(() => undefined);
      return old;
    }
    return this.refreshNow();
  }

  private refreshNow(): Promise<InventoryReport> {
    if (this.inflight !== null) return this.inflight;
    this.inflight = Promise.resolve(this.options()).then((o) => scanInventory(o))
      .then((r) => { this.cached = r; return r; })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** The last report without scanning, or null. */
  peek(): InventoryReport | null {
    return this.cached;
  }
}
