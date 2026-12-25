/**
 * Server composition root (spec 14): wires the vault, SQLite store, provider
 * registry, SSE hub, MCP controller, settings and the per-session runtime
 * manager into one injectable `ServerContext`.
 *
 * Everything is injectable so the contract/SSE/fault suites can run without a
 * real OS keyring, a real workspace, or a live provider.
 */
import { blockedModels, isBlocked } from "./router/blocked-models.js";
import { deadLocalRelay } from "./router/local-relay.js";
import { relocateSessions } from "./session/relocate.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { SessionStore, WorkspaceTrustStore, resolveRequestedMode, type PermissionMode } from "@harness-studio/harness";
import {
  createDefaultRegistry,
  loadStaticCatalog,
  OpenAICompatAdapter,
  catalogForProvider,
  type ModelInfo,
  type ProviderRegistry,
} from "@harness-studio/providers";
import { BrowserController, createBrowserTool } from "./browser/controller.js";
import { TerminalController } from "./terminal/controller.js";
import { SseHub } from "./hub/hub.js";
import { McpController } from "./mcp/controller.js";
import { RuntimeManager, type CustomProviderProfile } from "./session/manager.js";
import { Scheduler } from "./schedules.js";
import { FirstStart } from "./setup.js";
import { SettingsController, customProfilesFromSettings } from "./settings.js";
import { ModelPool } from "./model-pool.js";
import { TaskStore } from "./session/task-state.js";
import { limitsFromRegistry, QuotaLedger } from "./router/quota-policy.js";
import { APP_REGISTRY } from "./desktop-scan.js";
import { MCP_APPS } from "./agents.js";
import { profileStoreAt } from "./router/connector-bridge.js";
import { ProbeConsent, type ProbeVerdict } from "./router/probe-consent.js";
import { resolveLocalEndpoint, stackConfigText } from "./router/local-endpoint.js";
import { Connections, ModelRouter, Router, RouterSettings, type RouterHooks } from "./router/index.js";
import { levelResolver } from "./router/levels.js";
import { createDesktopTool } from "./router/desktop/desktop-tool.js";
import type { DesktopOperator } from "./router/desktop/operate.js";
import { createDesktopManager, createDesktopOperator, setDesktopManager, type DesktopManager } from "./router/desktop/index.js";
import { setJudgeFallback, setJudgeGateway } from "./router/desktop/brain-choice.js";
import { configureControls, createControlHub } from "./router/controls.js";
import { windowStatus } from "./router/window-scheduler.js";
import { OpenClawService, syncProviderRegistration } from "./openclaw/index.js";
import { createKeyBrain, createKeyJudge } from "./router/key-brain.js";
import { benchmarkStoreFor } from "./benchmarks/index.js";
import { BridgeHub } from "./bridge.js";
import { Vault, defaultDataDir } from "./vault/vault.js";
import { createLogger } from "./logging.js";
import { WorkspaceController } from "./workspace.js";

export interface ServerConfig {
  workspaceRoot: string;
  host: string;
  port: number;
  authToken?: string;
  version: string;
  startedAt: number;
}

export interface ServerContext {
  app: FastifyInstance;
  config: ServerConfig;
  vault: Vault;
  store: SessionStore;
  registry: ProviderRegistry;
  hub: SseHub;
  mcp: McpController;
  sessions: RuntimeManager;
  /** The first-start page's answers (setup.ts). */
  firstStart: FirstStart;
  routerSettings: RouterSettings;
  modelPool: ModelPool;
  router: Router;
  modelRouter: ModelRouter;
  /** How Harness-Studio reaches each CLI agent as a model, worked out by itself (router/connect.ts). */
  connections: Connections;
  /** Chatbots and desktop apps driven through their windows: only after the user allows each one (router/desktop). */
  desktop: DesktopManager;
  /** Operating any desktop program in the background, for the harness's own agent and for OpenClaw (router/desktop/operate.ts). */
  desktopOperator: DesktopOperator;
  bridge: BridgeHub;
  /** Persistent task state: one task per routed turn, with attempts, a workspace lease and a final verification. */
  tasks: TaskStore;
  /** What is known about each limit: read before a routed turn starts, written when a limit is hit (router/quota-policy.ts). */
  quota: QuotaLedger;
  /** The OpenClaw Gateway connection: off by default (openclaw/). */
  openclaw: OpenClawService;
  workspace: WorkspaceController;
  settings: SettingsController;
  trust: WorkspaceTrustStore;
  terminals: TerminalController;
  browser: BrowserController;
  scheduler: Scheduler;
  /** Static provider catalog (injectable in tests). */
  catalog: ModelInfo[];
  dataDir: string;
  userHome: string;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ContextOptions {
  workspaceRoot: string;
  host: string;
  port: number;
  authToken?: string;
  version: string;
  vault?: Vault;
  store?: SessionStore;
  registry?: ProviderRegistry;
  catalog?: ModelInfo[];
  dataDir?: string;
  dbPath?: string;
  userHome?: string;
  heartbeatMs?: number;
  ripgrep?: boolean;
  extraRoots?: string[];
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Opt-in redacted log file (spec 15 §S3). Omitted = stderr only. */
  logFile?: string;
  /**
   * Replaces the router's own seams (tests): the installed-agent scan, the runners, the clock.
   * Without it the router scans the machine it runs on.
   */
  routerHooks?: RouterHooks;
}

/** Whether Harness-Studio connects apps by itself: the user's switch (on by default), unless HARNESS_AUTO_CONNECT=0. */
export function automaticConnections(settings: { readonly autoConnect: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HARNESS_AUTO_CONNECT !== "0" && settings.autoConnect;
}

/**
 * The probe permission with a live switch: while `automatic()` says yes, an agent with no choice of its own may be tested. A "no" for an
 * agent, the user's own "yes" and the free-local rule are ProbeConsent's, unchanged.
 */
export class SwitchedConsent extends ProbeConsent {
  constructor(file: string | null, private readonly automaticNow: () => boolean, private readonly blocked: RegExp | null | (() => RegExp | null) = null, private readonly use: Pick<RouterSettings, "mayUse" | "useChoice" | "chosenOverDefaultBlock"> | null = null) {
    super(file, false);
  }

  override verdict(agentId: string, opts: { freeLocal?: boolean } = {}): ProbeVerdict {
    // A blocked app (Claude Code) gets no prompt at all, whatever else says.
    if (this.use?.mayUse("cli", agentId) === false) return { allowed: false, basis: "denied" };
    if (this.use?.chosenOverDefaultBlock("cli", agentId) !== true && isBlocked(typeof this.blocked === "function" ? this.blocked() : this.blocked, agentId)) return { allowed: false, basis: "blocked" };
    if (this.use?.useChoice("cli", agentId) === true) return { allowed: true, basis: "user-allowed" };
    const own = super.verdict(agentId, opts);
    return !own.allowed && own.basis === "not-allowed" && this.automaticNow() ? { allowed: true, basis: "automatic" } : own;
  }
}

/**
 * Custom profiles from user settings, plus the project's in a trusted folder
 * (spec 13). A user's own gateways stay available in every workspace.
 */
export function loadCustomProfiles(settings: SettingsController): Record<string, CustomProviderProfile> {
  return customProfilesFromSettings(settings.effective());
}

/**
 * The routing brain: a model behind any key the user already has (the ones the
 * first-run dialog offers, plus any custom profile) labels each prompt, and the
 * Gateway answers only when no key is configured. The rule router stays
 * authoritative either way: a brain that is off, slow or wrong returns null or
 * advice the router bounds.
 */
export function buildRouterBrain(deps: {
  registry: ProviderRegistry;
  vault: Vault;
  settings: SettingsController;
  routerSettings: RouterSettings;
  router: Router;
  openclaw: OpenClawService;
  log: (level: "info" | "warn" | "error", message: string) => void;
}): NonNullable<Parameters<ModelRouter["setBrain"]>[0]> {
  const asked = {
    providers: () => brainProviderOrder(deps.settings, deps.routerSettings.brainProvider),
    resolve: async (providerId: string) => {
      const auth = deps.vault.authContext();
      const profile = loadCustomProfiles(deps.settings)[providerId];
      if (profile !== undefined) {
        const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(profile.baseUrl);
        if (!local && (await deps.vault.read(profile.apiKeyRef ?? "provider:" + providerId)) === null) return null;
        return { adapter: new OpenAICompatAdapter({ profile }), auth };
      }
      const adapter = deps.registry.get(providerId as never);
      if (adapter === undefined) return null;
      // No key means no call: a failed request in front of every prompt is not a probe.
      if ((await deps.vault.read("provider:" + providerId)) === null) return null;
      return { adapter, auth };
    },
    limits: () => ({ allowPaid: deps.routerSettings.limits.allowPaid, localOnly: deps.routerSettings.limits.localOnly }),
  };
  // Asked by the desktop side as well, when this computer has no model of its own.
  if (process.env.VITEST === undefined) setJudgeFallback(createKeyJudge(asked));
  const keyBrain = createKeyBrain({
    ...asked,
    previousApp: () => deps.router.lastKey?.split("/")[0] ?? null,
    log: (level, message) => deps.log(level, message),
  });

  // Checked at most every few seconds: the vault is cheap, but this runs in front of every prompt.
  let keyCheckedAt = 0;
  let keyPresent = false;
  const anyKeyConfigured = async (): Promise<boolean> => {
    if (Date.now() - keyCheckedAt < 5_000) return keyPresent;
    keyCheckedAt = Date.now();
    for (const id of brainProviderOrder(deps.settings, deps.routerSettings.brainProvider)) {
      const profile = loadCustomProfiles(deps.settings)[id];
      const ref = profile?.apiKeyRef ?? "provider:" + id;
      if (profile !== undefined && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(profile.baseUrl)) {
        keyPresent = true;
        return true;
      }
      if ((await deps.vault.read(ref)) !== null) {
        keyPresent = true;
        return true;
      }
    }
    keyPresent = false;
    return false;
  };

  return async (input) => {
    const advice = await keyBrain(input);
    // A configured key is the brain. If it just failed, the rules decide: an unconfigured
    // OpenClaw gateway must not add a second failed call (and a 3-minute warm-up) to every prompt.
    if (advice !== null || (await anyKeyConfigured())) return advice;
    return deps.openclaw.advise(input);
  };
}

/** Fast hosted providers first; the chosen brain provider leads, HARNESS_ROUTER_PROVIDER pins or reorders them. */
function brainProviderOrder(settings: SettingsController, chosen: string | null): string[] {
  const fromEnv = (process.env.HARNESS_ROUTER_PROVIDER ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const preferred = ["groq", "gemini", "opencode"];
  const custom = Object.keys(loadCustomProfiles(settings));
  const native = ["anthropic", "openai", "zai"];
  return [...new Set([...fromEnv, ...(chosen !== null ? [chosen] : []), ...preferred, ...custom, ...native])];
}

/** Re-applies everything that depends on the workspace's settings and its trust state. */
export function reloadWorkspaceConfig(ctx: Omit<ServerContext, "app">): void {
  ctx.mcp.load();
  ctx.sessions.setCustomProviders(loadCustomProfiles(ctx.settings));
  ctx.sessions.setDefaultMode(workspaceDefaultMode(ctx.settings, ctx.log));
  ctx.sessions.applyWorkspaceTrust();
  void ctx.mcp.connectAll().catch((e: unknown) => {
    ctx.log("warn", "MCP connect failed: " + (e as Error).message);
  });
}

const PERMISSION_MODES = ["default", "auto", "acceptEdits", "plan", "bypass", "dontAsk"] as const;

function asPermissionMode(value: unknown): PermissionMode | undefined {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value)
    ? (value as PermissionMode)
    : undefined;
}

/**
 * Spec 15 §S9: a project's .harness/settings.json is repository-controlled, so it
 * may never choose bypass, and it chooses nothing at all until the folder is trusted.
 */
function workspaceDefaultMode(
  settings: SettingsController,
  log: (level: "warn" | "error", message: string) => void,
): PermissionMode {
  const decision = resolveRequestedMode(asPermissionMode(settings.effectiveProject().permissionMode), "project-settings");
  if (decision.downgraded) {
    log("warn", "project settings requested bypass: " + (decision.reason ?? "downgraded to default"));
  }
  return decision.mode;
}

export function createContext(opts: ContextOptions): Omit<ServerContext, "app"> {
  const workspaceRoot = path.resolve(opts.workspaceRoot);
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new Error(`Workspace is not a directory: ${workspaceRoot}`);
  }
  const userHome = opts.userHome ?? os.homedir();
  const dataDir = opts.dataDir ?? defaultDataDir();
  const log = opts.log ?? createLogger(opts.logFile !== undefined ? { logFile: opts.logFile } : {});

  const vault = opts.vault ?? new Vault({ dataDir });
  vault.ensureDataDir();

  const store = opts.store ?? new SessionStore(opts.dbPath ?? path.join(dataDir, "harness.db"));
  relocateSessions(store, dataDir, log);
  const registry = opts.registry ?? createDefaultRegistry();
  const catalog = opts.catalog ?? loadStaticCatalog();
  const hub = new SseHub({ store, heartbeatMs: opts.heartbeatMs, log });

  const trust = new WorkspaceTrustStore(userHome);
  const settings = new SettingsController({
    workspaceRoot,
    userHome,
    isProjectTrusted: (root) => trust.isAllowed(root),
    log,
  });
  const mcp = new McpController({
    workspaceRoot,
    userHome,
    trust,
    getSecret: (keyId) => vault.read(keyId),
    oauthStore: {
      read: (keyId) => vault.read(keyId),
      write: async (keyId, value) => {
        await vault.write(keyId, value);
      },
      remove: async (keyId) => {
        await vault.delete(keyId);
      },
    },
    oauthRedirectUrl: () => "http://127.0.0.1:" + opts.port + "/api/mcp/oauth/callback",
    log,
  });
  mcp.load();

  const browser = new BrowserController();
  // The agent has the harness's own browser (the Browser tool), so shell commands may not open the user's (tools/user-browser.ts).
  process.env.HARNESS_OWN_BROWSER = "1";

  const routerSettings = new RouterSettings(settings, {
    benchmarks: path.join(userHome, ".harness", "model-benchmarks.json"),
    schema: path.join(userHome, ".harness", "model-benchmarks.schema.json"),
    stats: path.join(dataDir, "router-profiles.json"),
  });
  const firstStart = new FirstStart(settings, routerSettings);
  // Five-level classification (router/levels.ts): benchmark scores from the user's benchmark file (the mean of
  // the coding and reasoning priors that exist), and the user's manual overrides. Other score sources can replace `score`.
  // A public leaderboard score (only on a confident name match, see benchmarks/match.ts) comes first; then the user's file.
  const benchmarks = benchmarkStoreFor(dataDir);
  levelResolver.configure({
    score: (modelId) => {
      const publicScore = benchmarks.scoreFor(modelId);
      if (publicScore !== null) return publicScore;
      const v = [routerSettings.prior(modelId, "coding"), routerSettings.prior(modelId, "reasoning")].filter((x): x is number => x !== undefined);
      return v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;
    },
    // Which leaderboards stand behind the score (shown in the ranking explanation); the user's own file otherwise.
    sources: (modelId) => (benchmarks.scoreFor(modelId) !== null ? (benchmarks.scoreDetail(modelId)?.sources.map((x) => x.id) ?? []) : ["benchmark file"]),
    override: (key, modelId) => routerSettings.levelOverride(key, modelId),
  });
  // The router, set below; the pool tells it when an agent's daily window is used up.
  let routerRef: Router | null = null;
  const modelPool = new ModelPool(path.join(userHome, ".harness", "model-pool.json"), {
    setAside: (agentId, reason, until) => {
      const rest = Math.max(60_000, (until ?? Date.now() + 60 * 60_000) - Date.now());
      for (const m of modelPool.view().models) if (m.agentId === agentId) routerRef?.rest(m.key, rest, reason);
      routerRef?.rest(agentId + "/worker", rest, reason);
    },
  });
  // query → router → a model on this device. Benchmark priors come from the user's file.
  const router = new Router(modelPool, {
    prior: (_agentId, modelId, level) => routerSettings.prior(modelId, level === "easy" ? "speed" : level === "hard" ? "reasoning" : "coding"),
    ...opts.routerHooks,
  });
  routerRef = router;
  // Rests survive a restart (a limited model is not asked again to find out); tests without their own home keep them in memory.
  if (opts.userHome !== undefined || process.env.VITEST === undefined) router.useRestFile(path.join(userHome, ".harness", "router-rests.json"));
  // A saved "window used up" rest of an app whose window has time left (one cleared on load) is lifted.
  for (const r of router.resting()) {
    const agentId = r.key.split("/")[0]!;
    if (/window is used up/.test(r.reason) && (modelPool.minutesLeft(agentId) ?? 0) > 0) router.wake(r.key);
  }
  // query → router → a model; Harness-Studio runs every tool. Its direct models come from the
  // provider list, set when the provider routes are registered.
  const modelRouter = new ModelRouter(router);
  if (process.env.VITEST === undefined) modelRouter.keepPace(path.join(userHome, ".harness", "data", "app-pace.json"));
  // Tests start with none found: nothing is run against the agents on the machine.
  // Connections are automatic (the user only types prompts): each agent gets one small test prompt unless it is denied.
  // The switch in Settings > Routing > Autopilot turns that off (read live); HARNESS_AUTO_CONNECT=0 forces it off.
  // Both go back to "only agents the user allowed".
  const testing = process.env.VITEST !== undefined;
  const autoConnect = (): boolean => !testing && automaticConnections(routerSettings);
  const blocked = (): RegExp | null => (testing ? null : blockedModels(process.env, routerSettings.blockedModels));
  const applyBlocked = () => {
    modelRouter.blocked = blocked();
    modelPool.blocked = blocked();
  };
  applyBlocked();
  modelRouter.mayUseAgent = (agentId) => routerSettings.mayUse("cli", agentId);
  modelRouter.chosenApp = (kind, id) => routerSettings.chosenOverDefaultBlock(kind, id);
  modelPool.chosenApp = (agentId) => routerSettings.chosenOverDefaultBlock("cli", agentId);
  routerSettings.onBlockedChange = applyBlocked;
  const consent = new SwitchedConsent(testing ? null : path.join(userHome, ".harness", "agent-consent.json"), autoConnect, blocked, routerSettings);
  // The pool's own automatic model tests follow the same permission.
  modelPool.mayAutoTest = (agentId) => consent.mayPrompt(agentId);
  const connections = new Connections(process.env.VITEST !== undefined ? null : path.join(userHome, ".harness", "cli-connections.json"), {
    consent,
    mayUse: (agentId) => routerSettings.mayUse("cli", agentId),
    // Each agent is proved with its cheapest free model (OpenCode: its own Zen models only).
    probeModel: (agentId) => {
      const models = modelPool.usableModels(agentId, 60).filter((m) => m.access === "free" || m.access === "login");
      const pick = (agentId === "opencode" ? models.filter((m) => m.access === "free") : models)
        .sort((a, b) => Number(b.tier === "fast") - Number(a.tier === "fast") || Number(/low|lite|mini|nano|flash/i.test(b.modelId)) - Number(/low|lite|mini|nano|flash/i.test(a.modelId)))[0];
      return pick === undefined || pick.modelId === "default" ? null : pick.modelId;
    },
    // OpenCode's free Zen models, for its server way: each has its own allowance.
    // Free models to try in turn when one's allowance is used up (OpenCode limits each on its own).
    probeModels: (agentId) => modelPool.usableModels(agentId, 60).filter((m) => m.access === "free").map((m) => m.modelId),
    // A proved way is that model's test too: the pool never spends a second prompt on it.
    // A real answer also shows the agent is signed in, so an earlier sign-in rest is out of date.
    onProved: (agentId, modelId, ms) => {
      modelPool.recordProof(agentId, modelId, { ok: true, ms });
      router.wakeSignIn(agentId);
    },
    // A CLI the table does not know (a user-added command), or a known one whose help shows no way: read-only probes, and its learned profile under <data>/connectors.
    // Tests start none of this: nothing is probed unless a test passes its own hook.
    // Ladder step "local endpoint": the harness's own llama-server (stack config / brain-models.json), checked only when a CLI's other ways failed. Never started from here.
    ...(process.env.VITEST === undefined ? { deadRelay: (d: { commands: string[] }) => deadLocalRelay(d.commands) } : {}),
    ...(process.env.VITEST === undefined ? { localEndpoint: () => resolveLocalEndpoint({ configText: () => stackConfigText() }) } : {}),
    ...(process.env.VITEST === undefined ? { unknownCli: { target: (a: { id: string; command?: string }, d: { commands: string[] } | undefined) => (a.command !== undefined ? { command: a.command } : d?.commands[0] !== undefined ? { command: d.commands[0] } : null), profiles: profileStoreAt(dataDir) } } : {}),
  });
  modelRouter.setConnections(connections);
  // Approval flags: the options come from each agent's own help; medium/high need the user's saved consent (default off). Applied only through approval-gate.ts.
  modelRouter.approvalOptions = (agentId) => connections.approvalOptionsFor(agentId);
  Object.defineProperty(modelRouter, "consentHighRiskApproval", { get: () => routerSettings.highRiskApprovalConsent, set: () => undefined, configurable: true, enumerable: true });
  // CLIs the user added by command are re-added (re-probed in the background) so they survive a restart.
  if (process.env.VITEST === undefined) for (const cmd of loadUserCommands(dataDir)) void connections.addCommand(cmd).catch(() => undefined);
  // Desktop apps: built here, started by nothing. The driver process starts on a Connect or a routed prompt, never at start-up.
  const desktop = createDesktopManager({ onDemand: autoConnect, dataDir: process.env.VITEST !== undefined ? null : dataDir, grants: { allowed: (id) => routerSettings.desktopAllowed(id), set: (id, on) => routerSettings.setDesktopAllowed(id, on), consent: () => routerSettings.desktopConsent, restart: () => routerSettings.desktopRestart, setConsent: (on) => routerSettings.setDesktopConsent(on) } });
  modelRouter.setDesktop(desktop);
  setDesktopManager(desktop);
  const desktopOperator = createDesktopOperator(desktop);
  // "Require harness-owned writes": a CLI edits files itself only with the user's per-agent say-so.
  modelRouter.setPolicy({ mayActDirectly: (agentId) => routerSettings.mayActDirectly(agentId), desktopOnly: () => routerSettings.desktopOnly });

  // Initialize brain provider from settings (only when a key or loopback endpoint is present; reuses static catalog).
  async function resolveBrainModel(brainProviderId: string): Promise<{ adapter: any; auth: ReturnType<Vault["authContext"]>; model: ModelInfo } | null> {
    const auth = vault.authContext();
    const custom = customProfilesFromSettings(settings.read("user"))[brainProviderId];
    if (custom !== undefined) {
      const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(custom.baseUrl);
      if (!local && (await vault.read(custom.apiKeyRef ?? "provider:" + brainProviderId)) === null) return null;
      const adapter = new OpenAICompatAdapter({ profile: custom });
      const models = await adapter.listModels(auth).catch(() => []);
      const model = models[0];
      return model ? { adapter, auth, model } : null;
    }
    const regAdapter = registry.get(brainProviderId as never);
    if (!regAdapter) return null;
    if ((await vault.read("provider:" + brainProviderId)) === null) return null;
    const known = catalogForProvider(regAdapter.id, catalog);
    const model = known[0];
    return model ? { adapter: regAdapter, auth, model } : null;
  }

  async function initBrainProvider() {
    const brainProviderId = routerSettings.brainProvider;
    if (!brainProviderId) return;
    const resolved = await resolveBrainModel(brainProviderId);
    if (resolved !== null) modelRouter.setBrainProvider(resolved);
  }

  // Initialize brain provider (don't await, let it run in background)
  initBrainProvider().catch(() => {});

  // Also listen for settings changes to update brain provider
  routerSettings.onBrainProviderChange = async (providerId: string | null) => {
    if (!providerId) {
      modelRouter.setBrainProvider(null);
      return;
    }
    const resolved = await resolveBrainModel(providerId);
    if (resolved !== null) modelRouter.setBrainProvider(resolved);
  };
  // What each app offers (models, efforts, session names, capabilities), read from the apps' own help and listings, and for
  // desktop apps from their driver. Tests never run an installed agent: they configure their own hub or none.
  if (process.env.VITEST === undefined) {
    const hub = createControlHub({ router, connections, settings: routerSettings });
    modelRouter.setControls(hub);
    configureControls(hub);
  }
  // OpenClaw (off by default): the routing brain advises the router, and the Gateway can be a model provider.
  const openclaw = new OpenClawService({
    readUser: () => settings.read("user"),
    writeUser: (doc) => { settings.replace("user", doc); },
    vault,
    limits: () => routerSettings.limits,
    winMinutes: (app) => {
      const w = router.windowState(app);
      const left = w === undefined ? null : windowStatus(w, Date.now()).remainingMs;
      return left === null ? undefined : Math.max(0, Math.ceil(left / 60_000));
    },
    previousApp: () => router.lastKey?.split("/")[0] ?? null,
    // The plugin's own failure records (the Gateway forwards only a coarse reason): where `npm run stack` has the plugin write them.
    ...(process.env.VITEST === undefined ? { pluginDiagnosticsFile: process.env.VCI_ROUTER_DIAGNOSTICS ?? fileURLToPath(new URL("../../../.openclaw-harness-state/vci-router-failures.jsonl", import.meta.url)) } : {}),
    log,
  });
  modelRouter.setBrain(buildRouterBrain({ registry, vault, settings, routerSettings, router, openclaw, log }));
  // The model's smaller judgments (unknown apps, app modes, which button) go through OpenClaw too, when it is on.
  if (process.env.VITEST === undefined) setJudgeGateway((system, question, options) => openclaw.judge(system, question, options));
  const quota = new QuotaLedger();
  modelRouter.setQuotaLedger(quota);
  // (c) The known time windows from the app registry (Freebuff's hour, ...) are ledger limits from the start; nothing else is assumed.
  for (const lim of limitsFromRegistry(APP_REGISTRY)) quota.setLimit(lim);
  syncProviderRegistration(openclaw, registry);
  const bridge = new BridgeHub();
  router.setWorkers({
    list: () => MCP_APPS.filter((m) => m.present !== undefined).flatMap((m) => {
      const seen = bridge.lastSeen.get(m.id);
      return seen === undefined ? [] : [{ id: m.id, name: m.name, lastSeen: seen }];
    }),
    run: (id, task, signal) => bridge.run(id, "task", task, "", signal),
  });
  // Tests keep task state in memory unless they set their own home, like the router rests.
  const tasks = new TaskStore({ file: opts.userHome !== undefined || process.env.VITEST === undefined ? path.join(dataDir, "task-state.json") : null });
  const sessions = new RuntimeManager({
    tasks,
    modelPool,
    router,
    modelRouter,
    routerSettings,
    bridge,
    extraTools: [createBrowserTool(browser), ...(desktop.driver.supported().ok ? [createDesktopTool(desktopOperator)] : [])],
    store,
    vault,
    registry,
    hub,
    mcp,
    workspaceRoot,
    userHome,
    dataRoot: dataDir,
    catalog,
    trust,
    customProviders: loadCustomProfiles(settings),
    defaultMode: workspaceDefaultMode(settings, log),
    ...(opts.extraRoots !== undefined ? { extraRoots: opts.extraRoots } : {}),
    log,
  });

  const workspace = new WorkspaceController({
    cwd: workspaceRoot,
    ...(opts.ripgrep !== undefined ? { ripgrep: opts.ripgrep } : {}),
  });

  const terminals = new TerminalController({
    cwd: () => workspace.path,
    env: () => vault.sanitizeEnv(),
    log,
  });

  return {
    config: {
      workspaceRoot,
      host: opts.host,
      port: opts.port,
      ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
      version: opts.version,
      startedAt: Date.now(),
    },
    vault,
    store,
    registry,
    hub,
    mcp,
    sessions,
    routerSettings,
    firstStart,
    modelPool,
    router,
    modelRouter,
    connections,
    desktop,
    desktopOperator,
    bridge,
    tasks,
    quota,
    openclaw,
    workspace,
    settings,
    trust,
    terminals,
    browser,
    scheduler: new Scheduler(userHome, sessions, log),
    catalog,
    dataDir,
    userHome,
    log,
  };
}

const USER_COMMANDS_FILE = "user-commands.json";

/** The commands the user added by hand (POST /api/router/connections/command), kept under the data dir. */
export function loadUserCommands(dataDir: string): string[] {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, USER_COMMANDS_FILE), "utf8"));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 260) : [];
  } catch {
    return [];
  }
}

export function rememberUserCommand(dataDir: string, command: string): void {
  if (process.env.VITEST !== undefined) return;
  try {
    const all = loadUserCommands(dataDir);
    if (all.includes(command)) return;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, USER_COMMANDS_FILE), JSON.stringify([...all, command], null, 2));
  } catch { /* kept in memory only */ }
}
