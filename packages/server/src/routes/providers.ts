/**
 * Provider routes (spec 13/14): list providers with key hints and model
 * capabilities, live connection test, and custom OpenAI-compatible profiles.
 *
 * Raw secrets never leave the vault: `keyHint` is the masked hint produced by
 * the storage backend at write time.
 */
import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  OkResponseSchema,
  ProviderAddBodySchema,
  ProviderCustomBodySchema,
  ProviderCustomResponseSchema,
  ProviderDirectoryResponseSchema,
  ProviderListResponseSchema,
  ProviderTestBodySchema,
  ProviderTestResponseSchema,
} from "@harness-studio/shared";
import {
  OpenAICompatAdapter,
  PROVIDER_DIRECTORY,
  catalogForProvider,
  urlPlaceholders,
  type ModelInfo,
  type ProviderAdapter,
  type ProviderId,
} from "@harness-studio/providers";
import type { ServerContext } from "../context.js";
import { loadCustomProfiles } from "../context.js";
import { badRequest, conflict, notFound, parseBody, parseParams, sendParsed } from "../errors.js";
import { assertConfirmed } from "../middleware/auth.js";
import { isLoopbackHost } from "../openclaw/config.js";
import { isRecord } from "../settings.js";
import { wayMayAct } from "../router/connect.js";
import { appModelId, RouterAdapter } from "../router/index.js";
import { projectContext } from "../workspace-state.js";
import { localServerUp } from "../router/local-relay.js";
import { hasProviderKey, providerKeyIds } from "../vault/vault.js";

const ProviderParams = z.object({ id: z.string().min(1) });

/** Providers that can run without a stored credential. */
/** Where the built-in providers that people also save by hand live. */
const NATIVE_HOSTS = new Set(["generativelanguage.googleapis.com", "api.anthropic.com", "api.openai.com", "openrouter.ai"]);
const KEYLESS = new Set(["ollama"]);

/** A key must not travel in the clear beyond this machine or the local network. */
export function isSafeProviderUrl(raw: string): boolean {
  const url = new URL(raw);
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  // Whole addresses only: 10.example.com is a public name, not a private address.
  return /^(localhost|\[::1\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local)$/i.test(url.hostname);
}

/**
 * A provider endpoint on another machine will receive the vaulted key. On a server that checks
 * a credential, adding or changing one needs the user's explicit confirmation (the UI asks, then
 * repeats the call with `X-Harness-Confirm`; see security plan F5).
 */
function confirmProviderEndpoint(app: FastifyInstance, request: FastifyRequest, id: string, baseUrl: string): void {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return; // the schema/URL checks report it
  }
  if (isLoopbackHost(host)) return;
  assertConfirmed(
    app,
    request,
    "provider-endpoint",
    id + "|" + baseUrl,
    "Provider \"" + id + "\" will send its API key to " + host + ". Confirm to continue.",
  );
}

interface TestResult {
  ok: boolean;
  error?: string;
  at: number;
}

const testResults = new Map<string, TestResult>();

/** A changed key invalidates what we learned with the old one. */
export function invalidateProviderState(keyId: string): void {
  if (!keyId.startsWith("provider:")) return;
  const id = keyId.slice("provider:".length);
  testResults.delete(id);
  for (const key of ["native:" + id, "custom:" + id]) {
    liveCache.delete(key);
    reading.delete(key);
  }
}

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llama.cpp", "llamacpp", "jan"]);
/** How long a prompt waits for a provider list that was never read. */
const ROUTER_LIST_WAIT_MS = 8_000;
const isFreeModel = (m: ModelInfo): boolean =>
  (m.inputCostPerMTok === 0 && m.outputCostPerMTok === 0) || /\(free\)|:free\b|-free\b/i.test((m.displayName ?? "") + " " + m.id);

/**
 * The models Harness-Studio can call itself, for the router (router/models.ts ModelSource): every configured provider's live list
 * (a stored key, or a keyless local one) and the user's custom profiles. Free, local and tool support are read off the models.
 */
export function directModelSource(ctx: ServerContext): NonNullable<Parameters<ServerContext["modelRouter"]["setSource"]>[0]> {
  const view = (providerId: string, local: boolean, models: ModelInfo[]) => models.filter((m) => !m.id.endsWith("/*")).map((m) => ({
    providerId, modelId: m.id, label: m.displayName ?? m.id, free: isFreeModel(m), local, tools: m.supportsTools, contextWindow: m.contextWindow,
  }));
  return {
    direct: async () => {
      const entries = await ctx.vault.list();
      const has = (keyId: string) => hasProviderKey(entries.map((e) => e.keyId), keyId);
      const auth = ctx.vault.authContext();
      const native = await Promise.all(ctx.registry.list().map(async (adapter) => {
        const id = String(adapter.id);
        if (!(KEYLESS.has(id) || has("provider:" + id))) return [];
        const models = await discoverModels("native:" + id, adapter, auth, catalogForProvider(adapter.id, ctx.catalog), { waitMs: ROUTER_LIST_WAIT_MS });
        return view(id, LOCAL_PROVIDERS.has(id), models);
      }));
      const customs = await Promise.all(Object.entries(loadCustomProfiles(ctx.settings)).map(async ([id, profile]) => {
        const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(profile.baseUrl);
        if (!local && !has(profile.apiKeyRef ?? "provider:" + id)) return [];
        const listed: ModelInfo[] = (profile.modelIds ?? []).map((modelId) => ({ provider: "openai-compat", id: modelId, displayName: modelId, contextWindow: profile.contextWindow ?? 128_000, maxOutputTokens: profile.maxOutputTokens ?? 0, supportsVision: false, supportsTools: profile.supportsTools ?? true, supportsThinking: false, source: "config" }));
        const models = await discoverModels("custom:" + id, new OpenAICompatAdapter({ profile }), auth, listed, { waitMs: ROUTER_LIST_WAIT_MS });
        return view(id, local, models);
      }));
      return [...native.flat(), ...customs.flat()];
    },
    allowPaid: () => ctx.routerSettings.limits.allowPaid,
    limits: () => ctx.routerSettings.limits,
    tokensToday: () => {
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      return ctx.store.sumTokensSince(midnight.getTime());
    },
  };
}

export function registerProviderRoutes(app: FastifyInstance, ctx: ServerContext): void {
  // The router calls these providers' models itself (a test or caller may replace the source).
  ctx.modelRouter.setSource(directModelSource(ctx));
  app.get("/api/providers", async (_request, reply) => {
    const entries = await ctx.vault.list();
    const hintFor = (keyId: string): string | null => {
      for (const id of providerKeyIds(keyId)) {
        const found = entries.find((e) => e.keyId === id);
        if (found !== undefined) return found.hint ?? null;
      }
      return null;
    };

    const providers: Array<{
      id: string;
      displayName: string;
      status: "connected" | "error" | "unconfigured" | "offline";
      keyHint: string | null;
      models: Array<{
        id: string;
        displayName?: string;
        contextWindow: number;
        maxOutputTokens: number;
        supportsVision: boolean;
        supportsTools: boolean;
        supportsThinking: boolean;
        inputCostPerMTok?: number;
        outputCostPerMTok?: number;
      }>;
    }> = [];

    const auth = ctx.vault.authContext();

    const nativeRows = await Promise.all(ctx.registry.list().map(async (adapter) => {
      const keyId = "provider:" + adapter.id;
      const hint = hintFor(keyId);
      const last = testResults.get(adapter.id);
      const configured = KEYLESS.has(adapter.id) || hint !== null;
      const status: "connected" | "error" | "unconfigured" | "offline" = KEYLESS.has(adapter.id) && !(await localServerUp(process.env.OLLAMA_HOST !== undefined && /^https?:/.test(process.env.OLLAMA_HOST) ? process.env.OLLAMA_HOST : "http://127.0.0.1:11434"))
        ? "offline"
        : last !== undefined && !last.ok
        ? "error"
        : configured
          ? "connected"
          : "unconfigured";
      const catalogModels = catalogForProvider(adapter.id, ctx.catalog);
      // configured providers get their live list when one is reachable
      const models = configured
        ? await discoverModels("native:" + adapter.id, adapter, auth, catalogModels)
        : catalogModels;
      return {
        id: String(adapter.id),
        displayName: adapter.displayName,
        status,
        keyHint: hint,
        models: models.map(toModelView),
      };
    }));

    const customs = loadCustomProfiles(ctx.settings);
    const customRows = await Promise.all(Object.entries(customs).map(async ([id, profile]) => {
      const keyRef = profile.apiKeyRef ?? "provider:" + id;
      const hint = hintFor(keyRef);
      const last = testResults.get(id);
      const adapter = new OpenAICompatAdapter({ profile });
      const listed: ModelInfo[] = (profile.modelIds ?? []).map((modelId) => ({
        provider: "openai-compat",
        id: modelId,
        displayName: modelId,
        contextWindow: profile.contextWindow ?? 128_000,
        maxOutputTokens: profile.maxOutputTokens ?? 0,
        supportsVision: profile.supportsVision ?? false,
        supportsTools: profile.supportsTools ?? true,
        supportsThinking: profile.supportsThinking ?? false,
        source: "config",
      }));
      const placeholder: ModelInfo = {
        provider: "openai-compat",
        id: profile.name + "/*",
        displayName: profile.displayName ?? profile.name,
        contextWindow: profile.contextWindow ?? 0,
        maxOutputTokens: profile.maxOutputTokens ?? 0,
        supportsVision: profile.supportsVision ?? false,
        supportsTools: profile.supportsTools ?? true,
        supportsThinking: profile.supportsThinking ?? false,
        source: "config",
      };
      const fallback = listed.length > 0 ? listed : [placeholder];
      // key present (or keyless local endpoint) → import the real catalog
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(profile.baseUrl);
      const models = hint !== null || isLocal
        ? await discoverModels("custom:" + id, adapter, auth, fallback)
        : fallback;
      return {
        id,
        displayName: profile.displayName ?? id,
        // A program on this computer is connected only while it runs.
        status: (isLocal && !(await localServerUp(profile.baseUrl)) ? "offline" : last !== undefined && !last.ok ? "error" : hint !== null || isLocal ? "connected" : "unconfigured") as
          | "offline"
          | "connected"
          | "error"
          | "unconfigured",
        keyHint: hint,
        models: models.map(toModelView),
      };
    }));

    // The router itself: "Universal Router · Auto" is one entry that is not a provider's model. A session on it picks a model per prompt.
    // Apps that work right now can be picked by hand as well; one that is both a program and a window is listed once.
    // An installed app that is closed is among them: it is opened when it is used. An agent that can only work by editing files itself
    // says so, and is used once the user has allowed that.
    const connectedApps = (): Array<{ id: string; name: string; note?: string; needsDirectAccess?: string }> => {
      const windows = ctx.desktop.choosableApps();
      const mustAsk = (id: string): boolean => {
        const way = ctx.connections.wayFor(id);
        return way !== null && wayMayAct(way) && !ctx.routerSettings.mayActDirectly(id);
      };
      const agents = ctx.connections.view().filter((c) => c.state === "connected" && ctx.routerSettings.mayUse("cli", c.agentId)).map((c) => ({ id: c.agentId, name: c.name, ...(mustAsk(c.agentId) ? { note: "Edits files itself: asks for your permission first", needsDirectAccess: c.agentId } : {}) }))
        // The same product's window needs no such permission.
        .filter((a) => a.needsDirectAccess === undefined || !windows.some((w) => w.id === a.id));
      const taken = new Set(agents.map((a) => a.id));
      return [...agents, ...windows.filter((a) => !taken.has(a.id)).map((a) => ({ id: a.id, name: a.name + " (its window)", ...(a.connected ? {} : { note: "Opened and connected when you use it" }) }))];
    };
    const size = projectContext(ctx.userHome, ctx.workspace.path) ?? undefined;
    const routerModel = RouterAdapter.model(undefined, size);
    const routerRow = { id: String(routerModel.provider), displayName: "Universal Router", status: "connected" as const, keyHint: null, models: [toModelView({ ...routerModel, displayName: "Auto" }), ...connectedApps().map((a) => ({ ...toModelView({ ...RouterAdapter.model(appModelId(a.id), size), displayName: a.name }), ...(a.note !== undefined ? { note: a.note } : {}), ...(a.needsDirectAccess !== undefined ? { needsDirectAccess: a.needsDirectAccess } : {}) }))] };

    // The same provider under two ids (its own adapter and a saved OpenAI-style address of the same host): the one without a key says
    // nothing new. Another address under a built-in provider's name is shown with that address, so that it is never taken for it.
    const named = new Set(nativeRows.map((r) => r.displayName.toLowerCase()));
    providers.push(...nativeRows, ...customRows
      .map((r) => ({ r, host: new URL(customs[r.id]!.baseUrl).hostname, same: named.has(r.displayName.toLowerCase()) }))
      .filter(({ r, host, same }) => !(same && r.status === "unconfigured" && NATIVE_HOSTS.has(host)))
      .map(({ r, host, same }) => (same && !NATIVE_HOSTS.has(host) ? { ...r, displayName: r.displayName + " (" + host + ")" } : r)), routerRow);
    providers.sort((a, b) => a.id.localeCompare(b.id));
    return sendParsed(reply, ProviderListResponseSchema, { providers });
  });

  app.post("/api/providers/:id/test", async (request, reply) => {
    const { id } = parseParams(ProviderParams, request.params);
    parseBody(ProviderTestBodySchema, request.body);
    const auth = ctx.vault.authContext();

    const custom = loadCustomProfiles(ctx.settings)[id];
    let adapter: ProviderAdapter | null = null;
    if (custom !== undefined) {
      adapter = new OpenAICompatAdapter({ profile: custom });
    } else {
      adapter = ctx.registry.get(id as ProviderId) ?? null;
    }
    if (adapter === null) throw notFound(`Unknown provider: ${id}`);

    const result = await adapter.testConnection(auth);
    testResults.set(id, {
      ok: result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
      at: Date.now(),
    });
    return sendParsed(reply, ProviderTestResponseSchema, {
      ok: result.ok,
      latencyMs: result.latencyMs,
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
  });

  app.get("/api/providers/directory", async (_request, reply) => {
    const added = new Set([...ctx.registry.list().map((a) => String(a.id)), ...Object.keys(loadCustomProfiles(ctx.settings))]);
    return sendParsed(reply, ProviderDirectoryResponseSchema, {
      providers: PROVIDER_DIRECTORY.map((p) => ({ ...p, placeholders: urlPlaceholders(p.baseUrl), added: added.has(p.id) })),
    });
  });

  // For the user, in every folder: unlike a project's list, it needs no folder trust.
  app.post("/api/providers", async (request, reply) => {
    const body = parseBody(ProviderAddBodySchema, request.body);
    if (ctx.registry.get(body.id as ProviderId) !== undefined) {
      throw conflict("provider.exists", body.displayName + " is already built in. Add its key above.");
    }
    if (!isSafeProviderUrl(body.baseUrl)) {
      throw badRequest("Use an https:// address. Plain http would send your key unencrypted; it is only allowed on this machine or your local network.");
    }
    confirmProviderEndpoint(app, request, body.id, body.baseUrl);
    ctx.settings.write("user", {
      customProviders: {
        [body.id]: {
          displayName: body.displayName,
          baseUrl: body.baseUrl.replace(/\/+$/, ""),
          apiKeyEnv: "provider:" + body.id,
          ...(body.modelIds !== undefined ? { modelIds: body.modelIds } : {}),
        },
      },
    });
    ctx.sessions.setCustomProviders(loadCustomProfiles(ctx.settings));
    invalidateProviderState("provider:" + body.id);
    return sendParsed(reply, ProviderCustomResponseSchema, { id: body.id, created: true }, 201);
  });

  app.delete("/api/providers/:id", async (request, reply) => {
    const { id } = parseParams(ProviderParams, request.params);
    const doc = ctx.settings.read("user");
    const current = isRecord(doc.customProviders) ? { ...doc.customProviders } : {};
    if (!(id in current)) throw notFound("Only providers you added can be removed: " + id);
    delete current[id];
    // Written whole: `write` merges, which would keep the entry being removed.
    fs.writeFileSync(ctx.settings.userPath(), JSON.stringify({ ...doc, customProviders: current }, null, 2) + "\n", "utf-8");
    await ctx.vault.delete("provider:" + id);
    ctx.sessions.setCustomProviders(loadCustomProfiles(ctx.settings));
    invalidateProviderState("provider:" + id);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  app.post("/api/providers/custom", async (request, reply) => {
    const body = parseBody(ProviderCustomBodySchema, request.body);
    confirmProviderEndpoint(app, request, body.id, body.baseUrl);
    const current = ctx.settings.read("user");
    const existed = isRecord(current.customProviders) && body.id in current.customProviders;

    const profile = {
      displayName: body.displayName,
      baseUrl: body.baseUrl,
      ...(body.apiKeyEnv !== undefined ? { apiKeyEnv: body.apiKeyEnv } : {}),
      ...(body.models !== undefined ? { models: body.models } : {}),
    };
    // Custom providers are user-scoped (global): the user's own key/endpoint,
    // so they must survive a folder switch and never depend on folder trust.
    ctx.settings.write("user", {
      customProviders: { [body.id]: profile },
    });
    ctx.sessions.setCustomProviders(loadCustomProfiles(ctx.settings));

    return sendParsed(reply, ProviderCustomResponseSchema, {
      id: body.id,
      created: !existed,
    }, existed ? 200 : 201);
  });
}

function toModelView(model: ModelInfo): {
  id: string;
  displayName?: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsTools: boolean;
  supportsThinking: boolean;
  inputCostPerMTok?: number;
  outputCostPerMTok?: number;
} {
  return {
    id: model.id,
    ...(model.displayName !== undefined && model.displayName !== model.id
      ? { displayName: model.displayName }
      : {}),
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    supportsVision: model.supportsVision,
    supportsTools: model.supportsTools,
    supportsThinking: model.supportsThinking,
    ...(model.inputCostPerMTok !== undefined && model.inputCostPerMTok >= 0
      ? { inputCostPerMTok: model.inputCostPerMTok }
      : {}),
    ...(model.outputCostPerMTok !== undefined && model.outputCostPerMTok >= 0
      ? { outputCostPerMTok: model.outputCostPerMTok }
      : {}),
  };
}

/** Live `/models` discovery results, cached per provider (5 min). */
const LIVE_TTL_MS = 5 * 60_000;
const liveCache = new Map<string, { at: number; models: ModelInfo[] }>();

/** Lists being read right now, so callers share one request instead of each starting their own. */
const reading = new Map<string, Promise<ModelInfo[] | null>>();

function readList(
  cacheKey: string,
  adapter: ProviderAdapter,
  auth: ReturnType<ServerContext["vault"]["authContext"]>,
): Promise<ModelInfo[] | null> {
  const running = reading.get(cacheKey);
  if (running !== undefined) return running;
  const asked = (async (): Promise<ModelInfo[]> => adapter.listModels(auth))().catch((): ModelInfo[] => []);
  const job: Promise<ModelInfo[] | null> = asked.then((models) => {
    const current = reading.get(cacheKey) === job;
    if (current) reading.delete(cacheKey);
    // Only a real list is cached: a transient failure must not hide models for 5 minutes.
    // The adapter's "no list available" row isn't a list: keep the models the user named.
    if (models.length === 0 || models.every((m) => m.id.endsWith("/*"))) return null;
    // A key changed while this was being read: the answer belongs to the old one and is not kept.
    if (current) liveCache.set(cacheKey, { at: Date.now(), models });
    return models;
  });
  reading.set(cacheKey, job);
  return job;
}

/**
 * Imports the provider's current model list. Falls back to the static catalog
 * (or the adapter's placeholder) when unreachable. Free models come back from
 * the adapters already labelled "… (free)".
 *
 * `waitMs` is for the router, where a prompt is waiting: an older list answers at
 * once (and is read again behind it), and a first list is waited for only that
 * long; the reading carries on and the next prompt has it.
 */
export async function discoverModels(
  cacheKey: string,
  adapter: ProviderAdapter,
  auth: ReturnType<ServerContext["vault"]["authContext"]>,
  fallback: ModelInfo[],
  opts: { waitMs?: number } = {},
): Promise<ModelInfo[]> {
  const cached = liveCache.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.at < LIVE_TTL_MS) return cached.models;
  const job = readList(cacheKey, adapter, auth).then((models) => models ?? fallback);
  if (opts.waitMs === undefined) return job;
  if (cached !== undefined) return cached.models;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<ModelInfo[]>((resolve) => {
    timer = setTimeout(() => resolve(fallback), opts.waitMs);
  });
  return Promise.race([job, late]).finally(() => clearTimeout(timer));
}

