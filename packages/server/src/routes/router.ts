/**
 * Settings → Universal Router: the router (what each level would pick, recent decisions,
 * resting models), the CLI agents on this computer and how each is reached, their models, the
 * thinking level and benchmark file, and the endpoints Harness-Studio's MCP bridge calls for agents
 * that work as MCP workers.
 */
import { keepWhatWasUsed, registerAppUseRoutes, type ScanSource } from "../router/app-use.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CliRouterViewSchema, ModelPoolViewSchema, OkResponseSchema, RouterPutBodySchema, RouterViewSchema, type RouterView } from "@harness-studio/shared";
import { automaticConnections, loadCustomProfiles, rememberUserCommand, type ServerContext } from "../context.js";
import { connectMcpApp, MCP_APPS, mcpAppConnected, mcpAppPresent, type FoundCliAgent } from "../agents.js";
import { verdictOf } from "../router/app-state.js";
import { APP_REGISTRY, lastAgents, refreshPath, scanDesktopApps, testLocalHttp, type DiscoveredApp, type Handshake } from "../desktop-scan.js";
import { desktopControlFor, setDesktopScanSource, VERDICTS_FILE } from "../router/desktop/index.js";
import { blockerOfCli, blockerOfWindow, registerBlockerRoutes } from "../router/blockers.js";
import { registerEverythingOnRoutes, turnEverythingOn } from "../router/everything-on.js";
import { brainPick } from "../router/desktop/brain-choice.js";
import { mirageEyes } from "../router/desktop/vlm-eyes.js";
import { DesktopCalls, runDesktopCall, type DesktopCall } from "../router/desktop/desktop-tool.js";
import { DesktopRunError } from "../router/desktop/calibrate.js";
import { judgePrograms } from "../router/desktop/discovered.js";
import { LEVEL_TABLE, LEVELS, levelResolver, type Level } from "../router/levels.js";
import { explainCandidate, rankWithExplanation, selectForTask } from "../router/ranking.js";
import { analyzeTask } from "../router/task-analysis.js";
import { buildTaskPrompt } from "../router/prompt-builder.js";
import { estimateUsage } from "../router/quota-policy.js";
import { detectBrainKey } from "../router/brain-key.js";
import { OpenAICompatAdapter, PROVIDER_DIRECTORY, urlPlaceholders, type ProviderAdapter, type ProviderId } from "@harness-studio/providers";
import { invalidateProviderState } from "./providers.js";
import { badRequest, notFound, parseBody, parseParams, parseQuery, sendParsed } from "../errors.js";

/** Proof from this session's connection tests, by app or agent id. */
const handshakes = new Map<string, Handshake>();
/** Executables or folders the user pointed the scan at; kept in the data folder so they survive a restart. */
const addedPaths: string[] = [];
/** Where the paths the user added are kept. */
const ADDED_FILE = "added-app-paths.json";
let addedLoaded = false;

function loadAddedPaths(dataDir: string): void {
  if (addedLoaded) return;
  addedLoaded = true;
  try {
    const doc: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, ADDED_FILE), "utf-8"));
    if (!Array.isArray(doc)) return;
    for (const entry of doc) if (typeof entry === "string" && !addedPaths.includes(entry)) addedPaths.push(entry);
  } catch {
    // Nothing saved yet, or not readable: the scan simply has no added paths.
  }
}

function saveAddedPaths(dataDir: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, ADDED_FILE), JSON.stringify(addedPaths, null, 2));
  } catch {
    // Kept for this run even when it cannot be written.
  }
}

const testing = new Set<string>();
/** The apps (every kind) the last scan found. */
export function scannedApps(): DiscoveredApp[] {
  return scan.apps;
}
/** The CLI agents the last scan found. */
export function scannedAgents(): FoundCliAgent[] {
  return scan.agents;
}

const scan = { running: false, step: "Not scanned yet", done: 0, total: 0, finishedAt: null as number | null, apps: [] as DiscoveredApp[], agents: [] as FoundCliAgent[] };

/**
 * The last scan kept on disk (in the data folder), so a restart or another background pass reads the machine again
 * only when the saved result is older than this, or when the user asks for a fresh scan. A full scan starts programs,
 * reads the registry and lists processes: it is not something to repeat every few minutes.
 */
const SCAN_CACHE_FILE = "scan-cache.json";
const SCAN_CACHE_TTL_MS = 3 * 60 * 60_000;
/** Raised when the scan learns to find more: a list saved by an older version is not used again. */
const SCAN_VERSION = 2;
function loadScanCache(dataDir: string): { at: number; apps: DiscoveredApp[]; agents: FoundCliAgent[] } | null {
  if (process.env.VITEST !== undefined) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(dataDir, SCAN_CACHE_FILE), "utf8")) as { v?: unknown; at?: unknown; apps?: unknown; agents?: unknown };
    if (doc.v !== SCAN_VERSION || typeof doc.at !== "number" || !Array.isArray(doc.apps) || !Array.isArray(doc.agents)) return null;
    if (Date.now() - doc.at > SCAN_CACHE_TTL_MS) return null;
    // A program that was moved or removed since (an update can change its folder): looked for again.
    if ((doc.apps as DiscoveredApp[]).some((a) => a.path != null && path.isAbsolute(a.path) && !fs.existsSync(a.path))) return null;
    return { at: doc.at, apps: doc.apps as DiscoveredApp[], agents: doc.agents as FoundCliAgent[] };
  } catch {
    return null;
  }
}
function saveScanCache(dataDir: string, apps: DiscoveredApp[], agents: FoundCliAgent[]): void {
  if (process.env.VITEST !== undefined) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, SCAN_CACHE_FILE);
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ v: SCAN_VERSION, at: Date.now(), apps, agents }));
    fs.renameSync(tmp, file);
  } catch {
    // The scan stays usable for this run even when the cache cannot be written.
  }
}

/** What the last scan found, for the list of apps that may be used. */
const scanSource: ScanSource = { finished: () => scan.finishedAt !== null && !scan.running, agents: () => scan.agents };

/** Finds the CLI agents on this machine and how each can be reached. Runs at start (reusing a fresh saved scan) and when asked. */
let scanning: Promise<void> = Promise.resolve();
export function startScan(ctx: Omit<ServerContext, "app">, opts: { force?: boolean } = {}): Promise<void> {
  if (scan.running) return scanning;
  loadAddedPaths(ctx.dataDir);
  if (opts.force !== true) {
    const cached = loadScanCache(ctx.dataDir);
    if (cached !== null) {
      scan.apps = cached.apps;
      scan.agents = cached.agents;
      scan.step = "Done";
      scan.done = scan.total;
      scan.finishedAt = cached.at;
      return refreshPath().catch(() => undefined);
    }
  }
  scan.running = true;
  scanning = (async () => {
    try {
      await refreshPath().catch(() => undefined);
      scan.apps = await scanDesktopApps((p) => {
        scan.step = p.step;
        scan.done = p.done;
        scan.total = p.total + 1;
      }, { handshakes, extraPaths: addedPaths });
      scan.agents = lastAgents;
      saveScanCache(ctx.dataDir, scan.apps, scan.agents);
      scan.step = "Done";
      // Unknown programs that look like AI apps: the local model says which are chat apps. In the background; asked once each,
      // and again at a later scan while the model is not up. Tests never ask it.
      if (process.env.VITEST === undefined) void judgePrograms(scan.apps, { file: path.join(ctx.dataDir, VERDICTS_FILE), ask: brainPick }).catch((e: unknown) => ctx.log("warn", "judging unknown apps failed: " + (e as Error).message));
    } catch (error) {
      scan.step = "Scan failed: " + (error as Error).message;
    } finally {
      scan.done = scan.total;
      scan.running = false;
      scan.finishedAt = Date.now();
    }
  })();
  return scanning;
}

export interface Preparation {
  /** Resolves as soon as a prompt has somewhere to go: at once when something saved from before can answer, else with `done`. */
  usable: Promise<void>;
  /** Resolves when the CLI agents are found and every model list was read again (background work). */
  done: Promise<void>;
}

/** Whether a prompt could be routed right now from what is already known (saved connections, model lists, configured providers). */
async function somethingRoutable(ctx: Omit<ServerContext, "app">): Promise<boolean> {
  try {
    return (await ctx.modelRouter.rank("medium", { conversation: true })).length > 0;
  } catch {
    return false;
  }
}

/**
 * Reads this device in the background: finds the CLI agents and lists their models. The first prompt waits for it only when
 * nothing is known yet (a first start); otherwise it goes straight to what is saved. No session is started here: live
 * sessions are kept only for the agent that is used (routes/warm-agents.ts).
 */
export function prepareAgents(ctx: Omit<ServerContext, "app">, onStep: (step: string) => void): Preparation {
  const done = (async () => {
    onStep("finding the CLI agents");
    await startScan(ctx);
    keepWhatWasUsed(ctx, scanSource);
    onStep("listing each agent's models");
    ctx.modelPool.setBudget({});
    await ctx.modelPool.refresh().catch(() => undefined);
  })();
  const usable = Promise.race([done, somethingRoutable(ctx).then((yes) => (yes ? undefined : done))]);
  return { usable, done };
}

/** Connects every agent the last scan found, in the background (read-only for those that may not be sent a prompt). */
export function connectScanned(ctx: Omit<ServerContext, "app">): Promise<void> {
  const versions = new Map(ctx.modelPool.view().agents.map((a) => [a.agentId, a.version]));
  return ctx.connections.connectAll(scan.agents.map((a) => ({ id: a.id, name: a.name, ready: a.ready, version: versions.get(a.id) ?? "?" }))).catch((e: unknown) => ctx.log("warn", "connecting the CLI agents failed: " + (e as Error).message));
}

/**
 * A desktop-capable app's connectability once the desktop manager knows more than the scan (an inspection or a failed Connect showed no
 * usable window); otherwise the scan's own value stays. Additive fields: the shared schema does not list them.
 */
function desktopConnectabilityOf(ctx: ServerContext, app: { id: string }): { connectability?: string; connectabilityNote?: string } {
  const v = ctx.desktop.view().find((d) => d.id === app.id);
  if (v === undefined || v.connectability === "NEEDS_CONSENT" || v.connectability === "UNKNOWN") return {};
  return { connectability: v.connectability, connectabilityNote: v.inspection?.reason ?? v.statusText };
}

/** A command-line agent's card says what its real connection says (one record for the page and the router). */
function agentStateOf(ctx: ServerContext, app: DiscoveredApp): Partial<DiscoveredApp> {
  const agentId = app.cli?.id;
  if (agentId === undefined || app.kind !== "cli") return {};
  const c = ctx.connections.view().find((x) => x.agentId === agentId);
  if (c === undefined) return {};
  const verdict = verdictOf(c, path.basename(app.path ?? "").replace(/\.(?:exe|cmd|bat)$/i, "") || null);
  if (verdict === null) return {};
  const answered = c.state === "connected";
  const last = c.tried.at(-1);
  return {
    ...verdict,
    fixHint: blockerOfCli(c, app.path ?? undefined)?.fix ?? verdict.fixHint,
    ...(c.transport !== null ? { transport: c.transport as DiscoveredApp["transport"] } : {}),
    ways: c.tried.length > 0 ? c.tried.map((t) => ({ way: t.transport as DiscoveredApp["ways"][number]["way"], result: t.ok ? "ok" as const : "failed" as const, detail: t.way + (t.error !== undefined && t.error !== "" ? ": " + t.error.replace(/\s+/g, " ").slice(0, 200) : "") })) : app.ways,
    ...(last !== undefined && c.state !== "testing" ? { handshake: { ok: answered, at: c.at, ms: last.ms, pid: null, model: c.answeredModel, excerpt: "" } } : {}),
  };
}

function view(ctx: ServerContext): RouterView {
  return {
    thinking: ctx.routerSettings.thinking,
    brainProvider: ctx.routerSettings.brainProvider,
    brainLocked: ctx.routerSettings.brainProvider === null,
    desktopOnly: ctx.routerSettings.desktopOnly,
    blockedModels: ctx.routerSettings.blockedModels,
    harnessOwnedWrites: ctx.routerSettings.harnessOwnedWrites,
    directAccess: ctx.routerSettings.directAccess,
    consentHighRiskApproval: ctx.routerSettings.highRiskApprovalConsent,
    scan: {
      ...scan,
      // An app the user allowed and connected as a desktop chat is "ready (desktop)": a way in beyond the assisted note.
      apps: scan.apps.map((app) => ({ ...app, ...agentStateOf(ctx, app), ...(ctx.desktop.isReady(app.id) ? { status: "ready (desktop)" as const, reasonCode: "CONNECTED" as const, handshake: undefined, transport: "DESKTOP", humanReason: "Allowed and connected as a desktop chat: the router can send it prompts through its window.", connectability: "CONNECTED" as const, connectabilityNote: "Connected over the desktop (UI Automation) transport." } : desktopConnectabilityOf(ctx, app)), testing: testing.has(app.cli?.id ?? app.id) || (app.cli !== undefined && ctx.connections.stateOf(app.cli.id) === "testing"), bridge: (ctx.bridge.lastSeen.get(app.id) ?? 0) > Date.now() - 90_000 })),
      agents: scan.agents.map((a) => ({ ...a, inRouter: a.ready })),
      mcpApps: MCP_APPS.map((m) => ({ id: m.id, name: m.name, file: m.file(), present: mcpAppPresent(m), connected: mcpAppConnected(m) })),
      added: [],
      registrySize: APP_REGISTRY.length,
    },
  };
}

const NextBody = z.object({ app_name: z.string().min(1).max(80), wait_seconds: z.number().min(0).max(25).optional() });
const SubmitBody = z.object({
  app_name: z.string().min(1).max(80),
  task_id: z.string().optional(),
  sub_model: z.string().max(120).optional(),
  thinking_level: z.string().max(40).optional(),
  output: z.string().max(400_000),
  limit_reached: z.boolean().optional(),
});
const RegisterBody = z.object({ app_name: z.string().min(1).max(80), sub_models: z.array(z.string().max(120)).max(20), thinking_levels: z.array(z.string().max(40)).max(10).optional() });
const MessageBody = z.object({ from_app: z.string().min(1).max(80), to_app: z.string().min(1).max(80), content: z.string().min(1).max(8000) });
const TextSchema = z.object({ text: z.string() });

/** An MCP worker names itself ("Freebuff"); it is known by its MCP app id where it has one. */
function appIdFor(name: string): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = norm(name);
  return MCP_APPS.find((m) => norm(m.id) === wanted || norm(m.name) === wanted || wanted.includes(norm(m.name)))?.id ?? wanted;
}

/** The bridge's own entry point, next to this file once built. */
function bridgeScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp-bridge.js");
}

export function bridgeEntry(port: number): { command: string; args: string[] } {
  return { command: process.execPath, args: [bridgeScript(), "--port", String(port)] };
}

export function registerRouterRoutes(app: FastifyInstance, ctx: ServerContext): void {
  setDesktopScanSource(() => scan.apps);
  registerAppUseRoutes(app, ctx, scanSource);
  // ---- desktop apps: chatbots and desktop agents driven through their windows. Off per app until the user allows it. ----
  // The router decides a model's level from its own tables (benchmarks first, an estimate otherwise): the app only names its models.
  const desktopView = () => ({
    platform: ctx.desktop.driver.supported(),
    consent: ctx.desktop.consent,
    consentText: "The general switch for windows. While it is on, Harness-Studio may type into the windows of the apps you switched on (Electron DevTools, else UI Automation) and type one short test message into each to connect them. Turn it off and none is used, whatever its own switch says.",
    apps: ctx.desktop.view().map((a) => ({ ...a, blocker: blockerOfWindow(a), models: a.models === null ? null : { at: a.models.at, models: a.models.models.map((m) => { const r = levelResolver.resolve({ key: a.id + "/" + m.id, modelId: m.id, legacyTier: "balanced" }); return { ...m, level: r.level, levelBasis: r.basis, ...(r.basis === "benchmark" && r.score !== null ? { levelScore: r.score } : {}) }; }) } })),
  });
  const desktopApp = (request: { params: unknown }) => {
    const { id } = parseParams(z.object({ id: z.string().min(1).max(80) }), request.params);
    if (ctx.desktop.app(id) === undefined) throw notFound("Not a desktop app Harness-Studio knows: " + id);
    return id;
  };
  app.get("/api/router/desktop", async (_request, reply) => reply.send(desktopView()));
  app.put("/api/router/desktop-consent", async (request, reply) => {
    const { consent } = parseBody(z.object({ consent: z.boolean() }), request.body);
    ctx.desktop.setConsent(consent);
    return reply.send(desktopView());
  });
  app.put("/api/router/desktop/:id", async (request, reply) => {
    const id = desktopApp(request);
    const { allowed } = parseBody(z.object({ allowed: z.boolean() }), request.body);
    ctx.desktop.setAllowed(id, allowed);
    ctx.routerSettings.setByHand("window", id, allowed);
    return reply.send(desktopView());
  });
  app.post("/api/router/desktop/:id/connect", async (request, reply) => {
    const id = desktopApp(request);
    // Whatever goes wrong here is an answer about the app, with its reason, never a bare server error.
    const result = await ctx.desktop.connect(id).catch((e: unknown) => ctx.desktop.noteFailed(id, (e as Error).message));
    return reply.send({ result: { ok: result.ok, status: result.status, reason: result.reason, at: result.at, stages: result.stages }, ...desktopView() });
  });
  // Reads the app's model picker (opens and closes it, clicks no option). Needs the app to be allowed and connected.
  app.post("/api/router/desktop/:id/models", async (request, reply) => {
    const id = desktopApp(request);
    let error: string | null = null;
    try {
      const control = desktopControlFor(id);
      if (control === null) throw new Error("not a desktop app");
      await control.listModels();
    } catch (e) {
      error = (e as Error).message;
    }
    return reply.send({ error, ...desktopView() });
  });
  app.post("/api/router/desktop/:id/stop", async (request, reply) => {
    const id = desktopApp(request);
    return reply.send({ stopped: ctx.desktop.stop(id), ...desktopView() });
  });
  app.delete("/api/router/desktop/:id/profile", async (request, reply) => {
    const id = desktopApp(request);
    return reply.send({ removed: ctx.desktop.removeProfile(id), ...desktopView() });
  });

  // ---- Desktop programs for an outside agent (openclaw-plugin/desktop-apps): the same calls as the harness's own Desktop tool. ----
  app.post("/api/desktop-tools/:call", async (request, reply) => {
    const { call } = parseParams(z.object({ call: z.enum(Object.keys(DesktopCalls) as [DesktopCall, ...DesktopCall[]]) }), request.params);
    const input = parseBody(DesktopCalls[call] as z.ZodType, request.body ?? {});
    const gone = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) gone.abort(); });
    try {
      return await reply.send({ ok: true, result: await runDesktopCall(ctx.desktopOperator, call, input, gone.signal) });
    } catch (e) {
      // A refusal is an answer for the agent to read, not a fault of the server.
      if (e instanceof DesktopRunError) return reply.send({ ok: false, code: e.code, error: e.message });
      throw e;
    }
  });

  // ---- Mirage eyes: the local vision model's status, and a look at the window in front. ----
  app.get("/api/desktop/eyes", async (_request, reply) => reply.send(await mirageEyes().status()));
  app.post("/api/desktop/eyes/look", async (request, reply) => {
    const body = parseBody(z.object({ sections: z.array(z.string()).optional() }), request.body ?? {});
    const driver = ctx.desktop.driver;
    if (driver.captureWindow === undefined) throw badRequest("This driver cannot capture a window's pixels.");
    // The window in front is the one the user means when they ask what is on screen.
    const fg = await driver.foregroundInfo();
    const windows = await driver.listWindows({ pids: [fg.pid] });
    const win = windows.find((w) => w.hwnd === fg.hwnd) ?? windows.find((w) => w.visible) ?? windows[0];
    if (win === undefined) throw badRequest("There is no window in front to look at.");
    // The same refusal as typing: a window with a password field is never captured for the model. The driver's own
    // snapshot already refuses one, so this also covers a window the proxy would not see.
    const snap = await driver.snapshot(win);
    if (snap.passwordField === true) throw badRequest("That window shows a password field, so it is not looked at.");
    const reading = await mirageEyes().describeWindow(driver, win, body.sections ?? ["text", "objects"]);
    return reply.send({
      window: { hwnd: win.hwnd, pid: win.pid, title: win.title ?? null },
      lines: reading.lines,
      objects: reading.objects,
      ...(reading.scene !== undefined ? { scene: reading.scene } : {}),
      ms: reading.ms,
      capture: reading.capture === undefined ? null : { width: reading.capture.width, height: reading.capture.height },
    });
  });

  // ---- the switch for automatic connections (Settings > Routing > Autopilot); kept in the user's settings. ----
  const autoConnectView = () => ({
    autoConnect: ctx.routerSettings.autoConnect,
    // What really applies: HARNESS_AUTO_CONNECT=0 forces it off whatever the switch says.
    effective: automaticConnections(ctx.routerSettings),
    envOff: process.env.HARNESS_AUTO_CONNECT === "0",
  });
  app.get("/api/router/auto-connect", async (_request, reply) => reply.send(autoConnectView()));
  app.put("/api/router/auto-connect", async (request, reply) => {
    const { autoConnect } = parseBody(z.object({ autoConnect: z.boolean() }).strict(), request.body);
    const before = automaticConnections(ctx.routerSettings);
    ctx.routerSettings.setAutoConnect(autoConnect);
    // Switched on: the agents the last scan found are connected now, in the background. Nothing runs before a scan (an empty
    // list would forget the saved connections).
    if (!before && automaticConnections(ctx.routerSettings) && scan.agents.length > 0) connectScanned(ctx);
    return reply.send(autoConnectView());
  });

  registerEverythingOnRoutes(app, ctx);
  registerBlockerRoutes(app, ctx, { ...scanSource, running: () => scan.running });

  // ---- the router's brain key: one key, any provider ----
  // The user pastes one key; its shape (or the provider they chose) says whom to ask. The first
  // provider that accepts it is the one the key is stored under and the one the brain uses. A key
  // no provider accepts changes nothing, so every Routing setting stays locked.
  const BrainKeyBody = z.object({ key: z.string().trim().min(8).max(500), provider: z.string().min(1).max(60).optional(), /** Also turn everything on (router/everything-on.ts). */ everything: z.boolean().optional() });
  const brainAdapter = (provider: string): ProviderAdapter | null => {
    const custom = loadCustomProfiles(ctx.settings)[provider];
    if (custom !== undefined) return new OpenAICompatAdapter({ profile: custom });
    const builtIn = ctx.registry.get(provider as ProviderId);
    if (builtIn !== undefined) return builtIn;
    const listed = hostedProviders.find((p) => p.id === provider);
    return listed === undefined ? null : new OpenAICompatAdapter({ profile: { name: listed.id, baseUrl: listed.baseUrl } });
  };
  /** Every provider the app can add by itself: a new installation has none of them in its settings yet. */
  const hostedProviders = PROVIDER_DIRECTORY.filter((p) => p.local !== true && urlPlaceholders(p.baseUrl).length === 0);
  const isLocalUrl = (url: string): boolean => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(url);
  /** Provider id to name, for everything a brain key can belong to (a local gateway has no key). */
  const brainProviders = (): Map<string, string> => {
    const names = new Map(hostedProviders.map((p) => [p.id, p.name]));
    for (const adapter of ctx.registry.list()) if ((adapter.id as string) !== "ollama") names.set(adapter.id as string, adapter.displayName);
    for (const [id, profile] of Object.entries(loadCustomProfiles(ctx.settings))) {
      if (isLocalUrl(profile.baseUrl)) names.delete(id);
      else if (!names.has(id)) names.set(id, profile.displayName ?? id);
    }
    return names;
  };
  const testBrainKey = (key: string, preferred?: string) => {
    const names = brainProviders();
    return detectBrainKey(key, {
      known: names.keys(),
      ...(preferred !== undefined ? { preferred } : {}),
      adapterFor: (id) => brainAdapter(id),
      nameOf: (id) => names.get(id) ?? id,
    });
  };
  /** A provider from the built-in list becomes one of the user's providers once its key works. */
  const addListedProvider = (id: string): void => {
    const listed = hostedProviders.find((p) => p.id === id);
    if (listed === undefined || ctx.registry.get(id as ProviderId) !== undefined || loadCustomProfiles(ctx.settings)[id] !== undefined) return;
    ctx.settings.write("user", { customProviders: { [id]: { displayName: listed.name, baseUrl: listed.baseUrl, apiKeyEnv: "provider:" + id } } });
    ctx.sessions.setCustomProviders(loadCustomProfiles(ctx.settings));
  };
  app.get("/api/router/brain/providers", async (_request, reply) =>
    reply.send({ providers: [...brainProviders()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)) }));
  // The key is tried but never written here: a bad key changes nothing.
  app.post("/api/router/brain/test", async (request, reply) => {
    const body = parseBody(BrainKeyBody, request.body);
    const result = await testBrainKey(body.key, body.provider);
    return reply.send(result.ok ? { ok: true, provider: result.provider, latencyMs: result.latencyMs } : { ok: false, error: result.error });
  });
  // Test, store and select in one step. Nothing unlocks unless a provider answered with this key.
  app.post("/api/router/brain", async (request, reply) => {
    const body = parseBody(BrainKeyBody, request.body);
    const result = await testBrainKey(body.key, body.provider);
    if (!result.ok) throw badRequest(result.error);
    addListedProvider(result.provider);
    await ctx.vault.write("provider:" + result.provider, body.key);
    invalidateProviderState("provider:" + result.provider);
    ctx.routerSettings.setBrainProvider(result.provider);
    if (body.everything === true) turnEverythingOn(ctx);
    return sendParsed(reply, RouterViewSchema, view(ctx));
  });
  // Remove the brain key (the router locks again until another is given).
  app.delete("/api/router/brain", async (_request, reply) => {
    ctx.routerSettings.setBrainProvider(null);
    return sendParsed(reply, RouterViewSchema, view(ctx));
  });

  app.get("/api/router", async (_request, reply) => sendParsed(reply, RouterViewSchema, view(ctx)));

  // The prompt bar's thinking level, for every model that has one.
  app.put("/api/router", async (request, reply) => {
    const body = parseBody(RouterPutBodySchema, request.body);
    if (body.thinking !== undefined) ctx.routerSettings.setThinking(body.thinking);
    if (body.brainProvider !== undefined) ctx.routerSettings.setBrainProvider(body.brainProvider);
    if (body.desktopOnly !== undefined) ctx.routerSettings.setDesktopOnly(body.desktopOnly);
    if (body.blockedModels !== undefined) ctx.routerSettings.setBlockedModels(body.blockedModels);
    if (body.harnessOwnedWrites !== undefined) ctx.routerSettings.setHarnessOwnedWrites(body.harnessOwnedWrites);
    if (body.directAccess !== undefined) ctx.routerSettings.setDirectAccess(body.directAccess.agentId, body.directAccess.allowed);
    if (body.consentHighRiskApproval !== undefined) ctx.routerSettings.setHighRiskApprovalConsent(body.consentHighRiskApproval);
    return sendParsed(reply, RouterViewSchema, view(ctx));
  });

  // The user's benchmark file, picked from disk in the tab. Each entry needs its source and date.
  app.post("/api/router/benchmarks", async (request, reply) => {
    try {
      const file = ctx.routerSettings.importBenchmarks(request.body);
      return sendParsed(reply, TextSchema, { text: "Imported " + file.entries.length + " benchmark entries." });
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  });

  app.delete("/api/router/profiles", async (_request, reply) => {
    ctx.routerSettings.profiles.reset();
    return sendParsed(reply, RouterViewSchema, view(ctx));
  });

  // ---- the scan: every CLI agent here, and how it can be reached ----
  app.post("/api/router/scan", async (_request, reply) => {
    // An explicit rescan always looks at the machine again (the automatic start-up scan reuses a fresh saved one).
    startScan(ctx, { force: true });
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  // Proves an agent answers: a one-line prompt through its own login, or a ping to a local server.
  app.post("/api/router/scan/test/:id", async (request, reply) => {
    const { id } = parseParams(z.object({ id: z.string().min(1).max(80) }), request.params);
    const found = scan.apps.find((a) => a.id === id);
    if (found === undefined) throw notFound("Not in the last scan: " + id);
    const agentId = found.cli?.id;
    const key = agentId ?? id;
    if (testing.has(key)) return sendParsed(reply, OkResponseSchema, { ok: true });
    testing.add(key);
    // A command-line agent is tested by the connection procedure the router itself relies on, so a pass here is a pass there.
    if (agentId !== undefined) {
      const agent = scan.agents.find((a) => a.id === agentId);
      const version = ctx.modelPool.view().agents.find((a) => a.agentId === agentId)?.version ?? "?";
      const job = ctx.connections.testConnection(agentId, agent === undefined ? undefined : { id: agent.id, name: agent.name, ready: agent.ready, version });
      if (job === null) {
        testing.delete(key);
        throw badRequest("Scan again first: " + agentId + " was not in the last scan.");
      }
      void job.catch((e: unknown) => ctx.log("warn", "connection test of " + agentId + " failed: " + (e as Error).message)).finally(() => testing.delete(key));
      return sendParsed(reply, OkResponseSchema, { ok: true });
    }
    void testLocalHttp(id)
      .then((shake) => {
        handshakes.set(key, shake);
        startScan(ctx);
      })
      .finally(() => testing.delete(key));
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  app.post("/api/router/scan/add", async (request, reply) => {
    const { path: file } = parseBody(z.object({ path: z.string().min(2).max(500) }), request.body);
    if (!fs.existsSync(file)) throw badRequest("Nothing at " + file);
    if (!addedPaths.includes(file)) addedPaths.push(file);
    saveAddedPaths(ctx.dataDir);
    startScan(ctx);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  // ---- the models each agent brings ----
  const poolView = () => {
    const v = ctx.modelPool.view();
    // `level`: the five-level classification (router/levels.ts); `tier` stays the catalog's three-tier value.
    return { ...v, agents: v.agents.map((a) => ({ ...a, minutesLeft: ctx.modelPool.minutesLeft(a.agentId) })), models: v.models.map((m) => { const r = levelResolver.resolve({ key: m.key, modelId: m.modelId, legacyTier: m.tier, contextWindow: m.contextWindow, free: m.access === "free" }); return { ...m, level: r.level, levelBasis: r.basis, ...(r.basis === "benchmark" && r.score !== null ? { levelScore: r.score } : {}) }; }) };
  };
  app.get("/api/router/pool", async (_request, reply) => sendParsed(reply, ModelPoolViewSchema, poolView()));
  app.post("/api/router/pool/refresh", async (_request, reply) => {
    void ctx.modelPool.refresh(undefined, { again: true }).catch(() => undefined);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });
  app.post("/api/router/pool/test", async (request, reply) => {
    const { key } = parseBody(z.object({ key: z.string().min(3).max(300) }), request.body);
    void ctx.modelPool.test(key, { force: true }).catch(() => undefined);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });
  // The user's OK to test, and then use, an agent's paid models. Testing them costs money.
  app.post("/api/router/pool/paid", async (request, reply) => {
    const { agentId, allow } = parseBody(z.object({ agentId: z.string().min(1).max(80), allow: z.boolean() }), request.body);
    if (allow) void ctx.modelPool.checkPaid(agentId).catch(() => undefined);
    else ctx.modelPool.allowPaid(agentId, false);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });
  // What the router may spend: paid models, local-only, token limits per task and per day. Paid use is off until turned on here.
  const LimitsBody = z.object({ allowPaid: z.boolean().optional(), localOnly: z.boolean().optional(), maxTokensPerTask: z.number().int().min(0).max(1_000_000_000).nullable().optional(), maxTokensPerDay: z.number().int().min(0).max(10_000_000_000).nullable().optional() });
  const limitsView = () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    return { limits: ctx.routerSettings.limits, usedToday: ctx.store.sumTokensSince(midnight.getTime()) };
  };
  app.get("/api/router/limits", async (_request, reply) => reply.send(limitsView()));
  app.put("/api/router/limits", async (request, reply) => {
    const body = parseBody(LimitsBody, request.body);
    ctx.routerSettings.setLimits({ ...body, ...(body.maxTokensPerTask === 0 ? { maxTokensPerTask: null } : {}), ...(body.maxTokensPerDay === 0 ? { maxTokensPerDay: null } : {}) } as never);
    return reply.send(limitsView());
  });
  // Manual level for a model (by pool key or model id): LOW | MEDIUM | HIGH | MAX | EXTRA, or null to clear. Beats any derived level.
  app.get("/api/router/levels", async (_request, reply) => reply.send({ levels: LEVEL_TABLE.map((l) => ({ id: l.id, label: l.label, wire: l.wire })), overrides: ctx.routerSettings.levelOverrides }));
  app.put("/api/router/levels", async (request, reply) => {
    const body = parseBody(z.object({ key: z.string().min(1).max(200), level: z.enum(LEVELS as unknown as [string, ...string[]]).nullable() }), request.body);
    ctx.routerSettings.setLevelOverride(body.key, body.level as Level | null);
    return reply.send({ overrides: ctx.routerSettings.levelOverrides });
  });
  app.put("/api/router/pool/settings", async (request, reply) => {
    const body = parseBody(z.object({ probesPerAgentPerDay: z.number().int().min(0).max(50).optional(), autoVerify: z.boolean().optional() }), request.body);
    ctx.modelPool.setBudget({ ...body, ...(body.autoVerify !== undefined ? { autoVerifyChosen: true } : {}) });
    return sendParsed(reply, ModelPoolViewSchema, poolView());
  });
  app.put("/api/router/pool/window", async (request, reply) => {
    const { agentId, minutes } = parseBody(z.object({ agentId: z.string().min(1).max(80), minutes: z.number().int().min(0).max(1440) }), request.body);
    ctx.modelPool.setWindow(agentId, minutes);
    return sendParsed(reply, ModelPoolViewSchema, poolView());
  });

  // ---- the router ----
  // What each level would pick now: direct models first, then CLI models Harness-Studio drives.
  const routerView = async () => {
    const levels = ["easy", "medium", "hard"] as const;
    const ranked = await Promise.all(levels.map((level) => ctx.modelRouter.rank(level)));
    const preview = Object.fromEntries(levels.map((level, i) => [level, ranked[i]!.slice(0, 5).map((c) => ({ key: c.key, label: c.label, score: Math.round(c.score), why: c.why, tier: c.tier, level: c.level, explain: explainCandidate(c, level, ctx.router, ctx.modelRouter) }))]));
    const connections = ctx.connections.view().map((c) => ({ ...c, way: c.way?.id ?? null }));
    return { lastKey: ctx.router.lastKey, preparing: ctx.router.preparationStep(), cooldowns: ctx.router.resting(), decisions: [...ctx.router.decisions].reverse().slice(0, 20), preview, connections };
  };
  // The capability ranking for one rating (easy | medium | hard), each candidate with why it stands there. `resting=0` hides resting models.
  app.get("/api/router/ranking", async (request, reply) => {
    const q = parseQuery(z.object({ level: z.enum(["easy", "medium", "hard"]), resting: z.enum(["0", "1"]).optional() }), request.query);
    const candidates = await rankWithExplanation(ctx.modelRouter, ctx.router, q.level, { includeResting: q.resting !== "0" });
    return reply.send({ level: q.level, candidates, leftOut: ctx.modelRouter.describeRejections() });
  });
  // Task analysis for a prompt: class, minimum level, the structured prompt (version + hash) and the candidate selection with its explanation. Runs nothing.
  app.post("/api/router/analyze", async (request, reply) => {
    const b = parseBody(z.object({ prompt: z.string().min(1).max(50_000), verifyCommand: z.string().max(500).nullable().optional() }), request.body);
    const analysis = analyzeTask(b.prompt);
    const prompt = buildTaskPrompt(analysis, { verifyCommand: b.verifyCommand ?? null });
    const ranked = await rankWithExplanation(ctx.modelRouter, ctx.router, analysis.difficulty, { includeResting: true });
    const usage = estimateUsage(analysis.complexity);
    const selection = selectForTask(ranked, { analysis, estimatedMinutes: usage.minutes });
    return reply.send({ analysis, prompt: { version: prompt.version, hash: prompt.hash, sections: prompt.sections, text: prompt.text }, estimate: usage, selection: { chosen: selection.chosen?.key ?? null, order: selection.order.map((c) => c.key), rows: selection.rows, message: selection.message, needsApproval: selection.needsApproval } });
  });
  app.get("/api/router/cli", async (_request, reply) => sendParsed(reply, CliRouterViewSchema, await routerView()));
  // Try every agent's ways again now (after signing in, or an update).
  app.post("/api/router/connections/retry", async (_request, reply) => {
    const versions = new Map(ctx.modelPool.view().agents.map((a) => [a.agentId, a.version]));
    void ctx.connections.connectAll(scan.agents.map((a) => ({ id: a.id, name: a.name, ready: a.ready, version: versions.get(a.id) ?? "?" })), { force: true });
    return reply.code(202).send({ ok: true });
  });
  // A CLI the user names by hand: a bare name on PATH, a full path to the program, or `wsl:<cmd>` / `wsl:<distro>:<cmd>` for a program that
  // exists only inside WSL. Checked first (400 with one clear sentence), then probed (read-only), connected, its profile stored.
  // needs-login / needs-payment come back as states; "wsl not installed" and "not in WSL" come back as the state "no way found" with the reason.
  app.post("/api/router/connections/command", async (request, reply) => {
    // `allowPrompt`: the user's explicit "test it now" (real prompts on the agent's own account). Default: read-only probing.
    const { command, force, allowPrompt } = parseBody(z.object({ command: z.string().min(1).max(260), force: z.boolean().optional(), allowPrompt: z.boolean().optional() }), request.body);
    let c;
    try {
      c = await ctx.connections.addCommand(command, { force: force === true || allowPrompt === true, allowPrompt: allowPrompt === true });
    } catch (e) {
      throw badRequest((e as Error).message);
    }
    rememberUserCommand(ctx.dataDir, command);
    return reply.send({ agentId: c.agentId, state: c.state, transport: c.transport, note: c.note, explain: c.explain ?? [] });
  });
  // "Test connection": without `confirm` it only says what the test will spend; with it, the agent is remembered as allowed and tested
  // with small real prompts in the background. Nothing else (start, scan, retry, autopilot) sends a prompt to an agent not allowed.
  app.post("/api/router/connections/test", async (request, reply) => {
    const { agentId, confirm } = parseBody(z.object({ agentId: z.string().min(1).max(80), confirm: z.boolean().optional() }), request.body);
    const found = scan.agents.find((a) => a.id === agentId);
    const known = ctx.connections.view().some((c) => c.agentId === agentId) || ctx.connections.userAdded().some((c) => c.id === agentId);
    if (found === undefined && !known) throw notFound("Not an agent Harness-Studio found or you added: " + agentId);
    const text = ctx.connections.describeTest(agentId, found?.name);
    if (confirm !== true) return reply.send({ needsConfirmation: true, text });
    const version = ctx.modelPool.view().agents.find((a) => a.agentId === agentId)?.version ?? "?";
    const job = ctx.connections.testConnection(agentId, found === undefined ? undefined : { id: found.id, name: found.name, ready: found.ready, version });
    if (job === null) throw badRequest("Scan again first: " + agentId + " was not in the last scan.");
    void job.catch((e: unknown) => ctx.log("warn", "connection test of " + agentId + " failed: " + (e as Error).message));
    return reply.code(202).send({ needsConfirmation: false, text });
  });
  // The persisted per-agent allow-list (empty at first). A "no" also stops routing to the agent.
  app.get("/api/router/connections/consent", async (_request, reply) => reply.send(ctx.connections.consentList()));
  app.put("/api/router/connections/consent", async (request, reply) => {
    const { agentId, allowed } = parseBody(z.object({ agentId: z.string().min(1).max(80), allowed: z.boolean() }), request.body);
    ctx.routerSettings.setAgentUse(agentId, allowed);
    ctx.connections.setConsent(agentId, allowed);
    return reply.send(ctx.connections.consentList());
  });
  app.post("/api/router/cli/cooldown/clear", async (request, reply) => {
    const { key } = parseBody(z.object({ key: z.string().min(3).max(300) }), request.body);
    ctx.router.wake(key);
    return sendParsed(reply, CliRouterViewSchema, await routerView());
  });

  // ---- the MCP bridge: agents that work as MCP workers pull tasks and hand back results ----
  app.post("/api/bridge/connect-all", async (_request, reply) => {
    const done: string[] = [];
    const failed: string[] = [];
    for (const m of MCP_APPS.filter(mcpAppPresent)) {
      try {
        connectMcpApp(m, bridgeEntry(ctx.config.port));
        done.push(m.name);
      } catch (e) {
        failed.push(m.name + ": " + (e as Error).message);
      }
    }
    const text = (done.length > 0 ? "Added Harness-Studio to " + done.join(", ") + "." : "No MCP apps found to add Harness-Studio to.") + (failed.length > 0 ? " Couldn't change: " + failed.join("; ") : "");
    return sendParsed(reply, TextSchema, { text });
  });

  app.post("/api/bridge/next", async (request, reply) => {
    const body = parseBody(NextBody, request.body);
    const { task, messages } = await ctx.bridge.next(appIdFor(body.app_name), (body.wait_seconds ?? 25) * 1000);
    const notes = messages.length === 0 ? "" : "\n\nMessages from other agents:\n" + messages.slice(-10).map((m) => "- " + m.from + ": " + m.content).join("\n");
    const text = task === null
      ? "No task for " + body.app_name + " right now. Ask again in a moment." + notes
      : "Task " + task.id + "\n\n" + (task.context !== "" ? task.context + "\n\n---\n\n" : "") + task.prompt + "\n\n---\nWhen done, call harness_submit_output with task_id \"" + task.id + "\"." + notes;
    return sendParsed(reply, TextSchema, { text });
  });

  app.post("/api/bridge/submit", async (request, reply) => {
    const body = parseBody(SubmitBody, request.body);
    const task = ctx.bridge.submit(appIdFor(body.app_name), body.task_id, body.output, body.limit_reached === true, body.sub_model, body.thinking_level);
    if (task === null) throw badRequest("No open task to submit to. Call harness_get_next_task first.");
    return sendParsed(reply, TextSchema, { text: body.limit_reached === true ? "Noted: Harness-Studio gives this task to the next model." : "Thanks, Harness-Studio has your result for " + task.id + "." });
  });

  app.post("/api/bridge/register", async (request, reply) => {
    const body = parseBody(RegisterBody, request.body);
    ctx.bridge.register(appIdFor(body.app_name), body.sub_models, body.thinking_levels ?? []);
    return sendParsed(reply, TextSchema, { text: "Harness-Studio noted " + body.sub_models.length + " models for " + body.app_name + "." });
  });

  app.post("/api/bridge/message", async (request, reply) => {
    const body = parseBody(MessageBody, request.body);
    ctx.bridge.message(body.from_app, body.to_app === "*" ? "*" : appIdFor(body.to_app), body.content);
    return sendParsed(reply, TextSchema, { text: "Message left for " + body.to_app + "." });
  });

  app.get("/api/bridge/config", async (_request, reply) => {
    return sendParsed(reply, TextSchema, { text: JSON.stringify({ mcpServers: { "the-vel": bridgeEntry(ctx.config.port) } }, null, 2) });
  });
}
