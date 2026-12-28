/**
 * What the router keeps between runs: the thinking level from the prompt bar, the user's
 * benchmark file (priors, each with its source and date), and measured stats per model. Saved
 * in the user's global settings under `router` and in the data folder.
 */
import { setupPending } from "../setup.js";
import fs from "node:fs";
import path from "node:path";
import { BENCHMARK_SCHEMA, ModelProfileRegistry, validateBenchmarkFile, type BenchmarkFile, type ModelStats } from "@harness-studio/harness";
import type { SettingsController } from "../settings.js";
import { isRecord } from "../settings.js";
import registry from "../app-registry.json" with { type: "json" };
import { DEFAULT_BLOCKED_WORDS } from "./blocked-models.js";
import { isLevel, type Level } from "./levels.js";

/** The apps desktop control covers by default: registry entries that carry a `desktop` block. */
const REGISTRY_DESKTOP_IDS: ReadonlySet<string> = new Set((registry.apps as Array<{ id: string; desktop?: unknown }>).filter((a) => a.desktop !== undefined).map((a) => a.id));

/** The ones of them that wait for the user's own "on" (registry `askFirst`). */
const ASK_FIRST_IDS: ReadonlySet<string> = new Set((registry.apps as Array<{ id: string; desktop?: { askFirst?: string } }>).filter((a) => a.desktop?.askFirst !== undefined).map((a) => a.id));

export type ThinkingChoice = "default" | "low" | "medium" | "high";

/**
 * What the user allows the router to spend. Everything is off or unlimited-by-default except
 * paid use, which is OFF until the user turns it on: Harness-Studio never spends money on its own.
 * Limits are in tokens, as reported by providers: there is no price table here, so there is no
 * money limit, and a call whose tokens weren't reported counts as unknown, not zero.
 */
export interface RouterLimits {
  /** Paid models may be used (as fallback or first choice, by their ranking). */
  allowPaid: boolean;
  /** Only models running on this machine; no remote model, and no CLI agent (they reach the cloud). */
  localOnly: boolean;
  /** Stop a task that has used this many tokens (reported input + output). null: no limit. */
  maxTokensPerTask: number | null;
  /** Stop all routed work for today once this many reported tokens were used. null: no limit. */
  maxTokensPerDay: number | null;
}

export const DEFAULT_LIMITS: RouterLimits = { allowPaid: false, localOnly: false, maxTokensPerTask: null, maxTokensPerDay: null };

/** Words the user typed for the never-use list: trimmed, lower case, each once. */
const cleanWords = (words: unknown[]): string[] => [...new Set(words.filter((w): w is string => typeof w === "string").map((w) => w.trim().toLowerCase()).filter((w) => w !== ""))].slice(0, 50);

function limitsFrom(value: unknown): RouterLimits {
  const v = isRecord(value) ? value : {};
  const cap = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null);
  return { allowPaid: v.allowPaid === true, localOnly: v.localOnly === true, maxTokensPerTask: cap(v.maxTokensPerTask), maxTokensPerDay: cap(v.maxTokensPerDay) };
}

export class RouterSettings {
  readonly profiles: ModelProfileRegistry;
  private thinkingValue: ThinkingChoice;
  /**
   * "Require harness-owned writes" (on by default): file changes go through Harness-Studio's own Write and
   * Edit tools, which checkpoint every change. A CLI that would edit files with its own tools is only
   * used when the user has allowed that agent direct file access.
   */
  private ownedWritesValue: boolean;
  /** Agents the user has let edit files themselves (snapshot before, diff after). */
  private directValue: Record<string, boolean>;
  /** Desktop apps the user allowed Harness-Studio to bring to the front and type into (router/desktop). Off unless set here. */
  private desktopValue: Record<string, boolean>;
  /** Command-line agents the user switched on or off (app-use.ts). */
  private agentUseValue: Record<string, boolean>;
  private appsAskValue: boolean;
  /** "Turn everything on": every app of the built-in list may be used without its own yes, also one installed later. */
  private everyAppValue: boolean;
  /** Apps the user switched off by hand ("cli:id", "window:id"): turning everything on leaves these off. Any other "off" only means nobody answered. */
  private readonly offByHand: Set<string>;
  /**
   * "Allow desktop control" (owner decision: ON by default, nothing asks the user). While it is on Harness-Studio may bring registry desktop apps
   * to the front and type into them; the user can turn it off and then it stays off (a saved `false` is never overridden).
   */
  private desktopConsentValue: boolean;
  /** "Restart apps to connect them" (off unless the user turns it on): a running app that cannot be driven is closed and started again with its developer port. */
  private desktopRestartValue = false;
  /**
   * "Connect apps automatically" (owner decision: ON by default). While on Harness-Studio connects agents by itself (one small test prompt each,
   * on that agent's quota) and opens an installed desktop app when a prompt needs it. A saved `false` is never overridden.
   */
  private autoConnectValue: boolean;
  /** The user's explicit consent to medium/high risk approval flags (router/approval-gate.ts). Off unless the user turned it on. */
  private highRiskApprovalValue = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private limitsValue: RouterLimits = { ...DEFAULT_LIMITS };
  /** Manual levels by model key or model id (levels.ts): the user's own say-so beats any derived level. */
  private levelOverridesValue: Record<string, Level> = {};
  /** The provider whose key classifies prompts, chosen in the first-run dialog (null = pick a fast one). */
  private brainProviderValue: string | null = null;
  /**
   * Temporary test scope: when on, the Universal Router only offers desktop apps
   * (chat windows it can drive), never CLI agents or direct provider models.
   * Off by default; the user can flip it from Settings → Routing while trying the
   * desktop path.
   */
  private desktopOnlyValue = false;
  /** Words of models that are never used (router/blocked-models.ts); null: the default list. */
  private blockedValue: string[] | null = null;

  /** @param files where the benchmark file and measured stats live; left out, memory only (tests). */
  constructor(private readonly settings: SettingsController, private readonly files?: { benchmarks: string; schema: string; stats: string }) {
    const saved = isRecord(settings.read("user").router) ? (settings.read("user").router as Record<string, unknown>) : {};
    this.thinkingValue = saved.thinking === "low" || saved.thinking === "medium" || saved.thinking === "high" ? saved.thinking : "default";
    this.ownedWritesValue = saved.harnessOwnedWrites !== false;
    this.directValue = isRecord(saved.directAccess) ? Object.fromEntries(Object.entries(saved.directAccess).filter(([, v]) => v === true).map(([k]) => [k, true])) : {};
    this.agentUseValue = isRecord(saved.agentUse) ? Object.fromEntries(Object.entries(saved.agentUse).filter(([, v]) => typeof v === "boolean") as Array<[string, boolean]>) : {};
    this.appsAskValue = saved.appsAsk === true;
    this.everyAppValue = saved.everyApp === true;
    this.offByHand = new Set(Array.isArray(saved.appsOff) ? saved.appsOff.filter((x): x is string => typeof x === "string") : []);
    this.desktopValue = isRecord(saved.desktopAllowed) ? Object.fromEntries(Object.entries(saved.desktopAllowed).filter(([, v]) => typeof v === "boolean") as Array<[string, boolean]>) : {};
    // Before the first-start page is answered nothing on this computer is connected or driven (setup.ts).
    const asked = !setupPending(settings.read("user"));
    this.desktopConsentValue = asked && saved.desktopConsent !== false;
    this.desktopRestartValue = saved.desktopRestart === true;
    this.autoConnectValue = asked && saved.autoConnect !== false;
    this.highRiskApprovalValue = saved.consentHighRiskApproval === true;
    this.limitsValue = limitsFrom(saved.limits);
    this.levelOverridesValue = isRecord(saved.levelOverrides) ? Object.fromEntries(Object.entries(saved.levelOverrides).filter(([, v]) => isLevel(v)) as Array<[string, Level]>) : {};
    this.brainProviderValue = typeof saved.brainProvider === "string" && saved.brainProvider.length > 0 ? saved.brainProvider : null;
    this.desktopOnlyValue = saved.desktopOnly === true;
    this.blockedValue = Array.isArray(saved.blockedModels) ? cleanWords(saved.blockedModels) : null;
    this.profiles = new ModelProfileRegistry((snapshot) => this.saveStats(snapshot));
    if (files === undefined) return;
    try {
      if (!fs.existsSync(files.benchmarks)) {
        fs.mkdirSync(path.dirname(files.benchmarks), { recursive: true });
        fs.writeFileSync(files.benchmarks, JSON.stringify({ $schema: "./model-benchmarks.schema.json", version: 1, entries: [] }, null, 2) + "\n");
      }
      fs.writeFileSync(files.schema, JSON.stringify(BENCHMARK_SCHEMA, null, 2) + "\n");
      this.profiles.setBenchmarks(JSON.parse(fs.readFileSync(files.benchmarks, "utf-8")) as BenchmarkFile);
    } catch { /* a broken file is reported when the user imports one */ }
    try {
      this.profiles.load(JSON.parse(fs.readFileSync(files.stats, "utf-8")) as Record<string, ModelStats>);
    } catch { /* no stats yet */ }
  }

  get thinking(): ThinkingChoice {
    return this.thinkingValue;
  }

  setThinking(value: ThinkingChoice): void {
    this.thinkingValue = value;
    this.save();
  }

  get harnessOwnedWrites(): boolean {
    return this.ownedWritesValue;
  }

  setHarnessOwnedWrites(on: boolean): void {
    this.ownedWritesValue = on;
    this.save();
  }

  /** Whether this agent may edit the project with its own tools. */
  mayActDirectly(agentId: string): boolean {
    return !this.ownedWritesValue || this.directValue[agentId] === true;
  }

  get directAccess(): Record<string, boolean> {
    return { ...this.directValue };
  }

  setDirectAccess(agentId: string, on: boolean): void {
    if (on) this.directValue[agentId] = true;
    else delete this.directValue[agentId];
    this.save();
  }

  /**
   * The master switch rules: off means no desktop app is driven, whatever the per-app choices say (so a user who turned it off is
   * never driven by a stale per-app "on"). With the master on, an app of the built-in registry is allowed unless the user switched
   * that one app off (one marked `askFirst` waits for its own "on"). Any other id (an app merely found on the computer) is never covered by the default: only its own saved "on".
   */
  desktopAllowed(appId: string): boolean {
    if (!this.desktopConsentValue) return false;
    const own = this.desktopValue[appId];
    if (this.appsAskValue) return own ?? (this.everyAppValue && REGISTRY_DESKTOP_IDS.has(appId));
    return REGISTRY_DESKTOP_IDS.has(appId) && !ASK_FIRST_IDS.has(appId) ? own !== false : own === true;
  }

  /** Whether each app waits for the user's own yes (app-use.ts); off only on an installation from before that, until its first scan. */
  get appsAsk(): boolean {
    return this.appsAskValue;
  }

  setAppsAsk(on: boolean): void {
    this.appsAskValue = on;
    this.save();
  }

  get everyApp(): boolean {
    return this.everyAppValue;
  }

  /** Every app may be used from now on, except the ones the user switched off by hand. */
  useEveryApp(): void {
    this.everyAppValue = true;
    this.appsAskValue = true;
    for (const id of Object.keys(this.agentUseValue)) if (this.agentUseValue[id] === false && !this.offByHand.has("cli:" + id)) delete this.agentUseValue[id];
    for (const id of Object.keys(this.desktopValue)) if (this.desktopValue[id] === false && !this.offByHand.has("window:" + id)) delete this.desktopValue[id];
    this.save();
    this.onBlockedChange?.();
  }

  /** Whether the user switched this app off by hand. */
  switchedOff(kind: "cli" | "window", id: string): boolean {
    return this.offByHand.has(kind + ":" + id);
  }

  /** Notes that the user set this switch by hand (the switch itself is set by the caller). */
  setByHand(kind: "cli" | "window", id: string, on: boolean): void {
    if (on) this.offByHand.delete(kind + ":" + id);
    else this.offByHand.add(kind + ":" + id);
    this.save();
  }

  /** The user's own answer for an app, or undefined. */
  useChoice(kind: "cli" | "window", id: string): boolean | undefined {
    return kind === "cli" ? this.agentUseValue[id] : this.desktopValue[id];
  }

  setAgentUse(agentId: string, on: boolean): void {
    this.agentUseValue[agentId] = on;
    this.save();
    this.onBlockedChange?.();
  }

  /** Whether Harness-Studio may use this app at all. */
  mayUse(kind: "cli" | "window", id: string): boolean {
    return kind === "window" ? this.desktopAllowed(id) : (this.agentUseValue[id] ?? (!this.appsAskValue || this.everyAppValue));
  }

  /** Whether the user switched this app on by itself: then the built-in never-use words do not count for it. The user's own list always does. */
  chosenOverDefaultBlock(kind: "cli" | "window", id: string): boolean {
    return this.mayUse(kind, id) && (this.everyAppValue || this.useChoice(kind, id) === true) && this.blockedValue === null && process.env["HARNESS_BLOCKED_MODELS"] === undefined;
  }

  /** The user's own per-app choice, or undefined when there is none. */
  desktopChoice(appId: string): boolean | undefined {
    return this.desktopValue[appId];
  }

  setDesktopAllowed(appId: string, on: boolean): void {
    this.desktopValue[appId] = on;
    this.save();
  }

  get desktopConsent(): boolean {
    return this.desktopConsentValue;
  }

  setDesktopConsent(on: boolean): void {
    this.desktopConsentValue = on;
    this.save();
  }

  get desktopRestart(): boolean {
    return this.desktopRestartValue;
  }

  setDesktopRestart(on: boolean): void {
    this.desktopRestartValue = on;
    this.save();
  }

  get autoConnect(): boolean {
    return this.autoConnectValue;
  }

  setAutoConnect(on: boolean): void {
    this.autoConnectValue = on;
    this.save();
  }

  get highRiskApprovalConsent(): boolean {
    return this.highRiskApprovalValue;
  }

  setHighRiskApprovalConsent(on: boolean): void {
    this.highRiskApprovalValue = on;
    this.save();
  }

  get limits(): RouterLimits {
    return { ...this.limitsValue };
  }

  setLimits(patch: Partial<RouterLimits>): RouterLimits {
    this.limitsValue = limitsFrom({ ...this.limitsValue, ...patch });
    this.save();
    return this.limits;
  }

  get levelOverrides(): Record<string, Level> {
    return { ...this.levelOverridesValue };
  }

  /** Sets (or, with null, clears) the manual level of a model, by its pool key or model id. */
  setLevelOverride(key: string, level: Level | null): void {
    if (level === null) delete this.levelOverridesValue[key];
    else this.levelOverridesValue[key] = level;
    this.save();
  }

  /** The manual level for a model: its pool key first, then its model id. */
  levelOverride(key: string, modelId: string): Level | null {
    return this.levelOverridesValue[key] ?? this.levelOverridesValue[modelId] ?? null;
  }

  /** The provider whose key classifies prompts; null lets the router pick a fast one. */
  get brainProvider(): string | null {
    return this.brainProviderValue;
  }

  setBrainProvider(providerId: string | null): void {
    this.brainProviderValue = providerId !== null && providerId.trim().length > 0 ? providerId.trim() : null;
    this.save();
    if (this.onBrainProviderChange !== undefined) {
      this.onBrainProviderChange(this.brainProviderValue);
    }
  }

  /** Called when brainProvider changes (wired by context.ts to update SimpleRouter). */
  onBrainProviderChange?: (providerId: string | null) => void;

  /** True while the router is restricted to desktop chat apps (a test scope). */
  get desktopOnly(): boolean {
    return this.desktopOnlyValue;
  }

  setDesktopOnly(on: boolean): void {
    this.desktopOnlyValue = on;
    this.save();
  }

  /** The words of models that are never used, wherever they are offered. */
  get blockedModels(): string[] {
    return this.blockedValue ?? [...DEFAULT_BLOCKED_WORDS];
  }

  setBlockedModels(words: string[]): void {
    this.blockedValue = cleanWords(words);
    this.save();
    this.onBlockedChange?.();
  }

  /** Called when the never-use list changes (wired by context.ts). */
  onBlockedChange?: () => void;

  private save(): void {
    const doc = this.settings.read("user");
    // Only the router's own keys are kept; the old role settings are dropped on the next save.
    this.settings.replace("user", { ...doc, router: { thinking: this.thinkingValue, brainProvider: this.brainProviderValue, desktopOnly: this.desktopOnlyValue, harnessOwnedWrites: this.ownedWritesValue, directAccess: this.directValue, desktopAllowed: this.desktopValue, agentUse: this.agentUseValue, appsAsk: this.appsAskValue, everyApp: this.everyAppValue, appsOff: [...this.offByHand], desktopConsent: this.desktopConsentValue, desktopRestart: this.desktopRestartValue, autoConnect: this.autoConnectValue, consentHighRiskApproval: this.highRiskApprovalValue, limits: this.limitsValue, levelOverrides: this.levelOverridesValue, ...(this.blockedValue !== null ? { blockedModels: this.blockedValue } : {}) } });
  }

  importBenchmarks(doc: unknown): BenchmarkFile {
    const file = validateBenchmarkFile(doc);
    this.profiles.setBenchmarks(file);
    if (this.files !== undefined) fs.writeFileSync(this.files.benchmarks, JSON.stringify({ $schema: "./model-benchmarks.schema.json", ...file }, null, 2) + "\n");
    return file;
  }

  /** A model's prior for a level, 0..100, or undefined when nothing trustworthy is known. */
  prior(modelId: string, axis: "speed" | "coding" | "reasoning"): number | undefined {
    const blended = this.profiles.score(modelId, axis, "medium");
    return blended.confidence === "low" ? undefined : blended.value;
  }

  /** Written at most once a second: a busy run records a sample per step. */
  private saveStats(_snapshot: Record<string, ModelStats>): void {
    if (this.files === undefined || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => this.flush(), 1000);
    this.saveTimer.unref();
  }

  /** Writes the measured stats now (what is current, not what was current when the timer was set) and stops the timer. */
  flush(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.files === undefined) return;
    try {
      fs.mkdirSync(path.dirname(this.files.stats), { recursive: true });
      fs.writeFileSync(this.files.stats, JSON.stringify(this.profiles.snapshot()) + "\n");
    } catch { /* stats are a convenience */ }
  }
}
