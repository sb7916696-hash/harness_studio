/**
 * The autopilot's view of applications, providers and models (inventory/exposure.ts) built from the live server context.
 * Reads only: the vault listing (key ids and hints, never a secret), the provider settings, the model pool, the router's resting list,
 * the desktop manager's last views and the control hub's snapshots. No network call, no prompt, no window is touched.
 */
import { catalogForProvider } from "@harness-studio/providers";
import { CLI_AGENTS } from "../agents.js";
import { loadCustomProfiles, type ServerContext } from "../context.js";
import { buildExposure, type Exposure, type ProviderIntegration } from "../inventory/exposure.js";
import type { InventoryService } from "../inventory/index.js";
import { controlHub } from "../router/controls.js";
import { scannedApps } from "../routes/router.js";
import { hasProviderKey } from "../vault/vault.js";

/** Providers that run without a stored credential (same rule as routes/providers.ts). */
const KEYLESS = new Set(["ollama"]);

/** Provider integrations that are configured: a vault key id `provider:<id>`, or a keyless / local endpoint. Declared models only. */
export async function providerIntegrations(ctx: ServerContext): Promise<ProviderIntegration[]> {
  const keys = new Set((await ctx.vault.list()).map((e) => e.keyId));
  const hasKey = (keyId: string) => hasProviderKey(keys, keyId);
  const out: ProviderIntegration[] = [];
  for (const adapter of ctx.registry.list()) {
    const keyless = KEYLESS.has(String(adapter.id));
    const configured = keyless || hasKey("provider:" + adapter.id);
    out.push({
      id: String(adapter.id), name: adapter.displayName, configured, keyless, baseUrl: null,
      models: catalogForProvider(adapter.id, ctx.catalog).map((m) => ({ id: m.id, contextWindow: m.contextWindow > 0 ? m.contextWindow : null, outputLimit: m.maxOutputTokens > 0 ? m.maxOutputTokens : null, tools: m.supportsTools, reasoning: m.supportsThinking })),
    });
  }
  for (const [id, profile] of Object.entries(loadCustomProfiles(ctx.settings))) {
    const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(profile.baseUrl);
    out.push({
      id, name: profile.displayName ?? id, configured: local || hasKey(profile.apiKeyRef ?? "provider:" + id), keyless: local, baseUrl: profile.baseUrl,
      models: (profile.modelIds ?? []).map((m) => ({ id: m, contextWindow: profile.contextWindow ?? null, outputLimit: profile.maxOutputTokens != null && profile.maxOutputTokens > 0 ? profile.maxOutputTokens : null, tools: profile.supportsTools ?? null, reasoning: profile.supportsThinking ?? null })),
    });
  }
  return out;
}

/** Whether an application's own control lets a model be chosen, and what that rests on. */
export function selectionOf(ctx: ServerContext, appId: string): { supported: boolean; basis: string } {
  const def = CLI_AGENTS.find((d) => d.id === appId);
  if (def !== undefined) return def.modelArgs !== undefined ? { supported: true, basis: "its own help documents a model option" } : { supported: false, basis: "its help documents no model option" };
  const profile = ctx.desktop.profile(appId);
  if (profile?.modelPicker !== undefined) return { supported: true, basis: "a model picker was found on its window" };
  return { supported: false, basis: ctx.desktop.app(appId) !== undefined ? "no model picker has been found on its window (connect it and read its models first)" : "no control interface selects models" };
}

export async function liveExposure(ctx: ServerContext, inventory: InventoryService): Promise<Exposure> {
  const report = await inventory.get(false);
  const hub = controlHub();
  return buildExposure({
    report,
    scan: scannedApps(),
    pool: ctx.modelPool.view().models,
    desktop: ctx.desktop.view().map((v) => ({ id: v.id, name: v.name, installed: v.installed, connectability: v.connectability, inspection: v.inspection, hasModelPicker: v.profile?.hasModelPicker === true, models: v.models === null ? null : v.models.models.map((m) => ({ id: m.id, label: m.label, usable: m.usable, ...(m.effortLevels !== undefined ? { effortLevels: m.effortLevels } : {}) })), ready: v.state === "ready" })),
    providers: await providerIntegrations(ctx),
    resting: ctx.router.resting(),
    selection: (id) => selectionOf(ctx, id),
    capabilities: (id) => hub?.peek(id)?.capabilities ?? null,
    codingAgents: new Set(CLI_AGENTS.map((d) => d.id)),
  });
}
