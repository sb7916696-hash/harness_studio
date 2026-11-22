/**
 * OpenClaw Gateway settings: what the user chose, validated. Stored in the USER settings file
 * (never a project's: a repository must not be able to point the token at another host) under
 * `openclaw`. The shared-secret token is NOT here: it lives in the vault under `provider:openclaw`.
 */
import { isRecord } from "../settings.js";

export const OPENCLAW_PROVIDER_ID = "openclaw";
export const OPENCLAW_KEY_ID = "provider:openclaw";
export const DEFAULT_BASE_URL = "http://127.0.0.1:18789";
export const DEFAULT_BRAIN_TIMEOUT_MS = 4_000;

export interface OpenClawSettings {
  /** Master switch ("Use OpenClaw"). Off by default. */
  enabled: boolean;
  baseUrl: string;
  /** Ask the Gateway's decision model for the routing facts (default off). */
  useBrain: boolean;
  /** Offer the Gateway's agent targets as models for the harness's own tool loop (default off). */
  useProvider: boolean;
  /** The brain's deadline; past it the rule-based router is used. */
  timeoutMs: number;
  /** The Gateway agent that owns the routing tool (sent as `agentId` on /tools/invoke). Empty = not sent (a Gateway with one default agent). */
  brainAgentId: string;
  /** The user explicitly allows a non-loopback host (the token then travels there). */
  allowRemote: boolean;
  /** Gateway targets have no price list: "paid" (default) keeps them behind the paid-use switch. */
  providerCost: "paid" | "free";
}

export const DEFAULT_SETTINGS: OpenClawSettings = {
  enabled: false,
  baseUrl: DEFAULT_BASE_URL,
  useBrain: false,
  useProvider: false,
  timeoutMs: DEFAULT_BRAIN_TIMEOUT_MS,
  brainAgentId: "",
  allowRemote: false,
  providerCost: "paid",
};

export function normalizeSettings(value: unknown): OpenClawSettings {
  const v = isRecord(value) ? value : {};
  const timeout = typeof v.timeoutMs === "number" && Number.isFinite(v.timeoutMs) ? Math.min(60_000, Math.max(250, Math.floor(v.timeoutMs))) : DEFAULT_BRAIN_TIMEOUT_MS;
  return {
    enabled: v.enabled === true,
    baseUrl: typeof v.baseUrl === "string" && v.baseUrl.trim() !== "" ? v.baseUrl.trim().replace(/\/+$/, "") : DEFAULT_BASE_URL,
    useBrain: v.useBrain === true,
    useProvider: v.useProvider === true,
    timeoutMs: timeout,
    brainAgentId: typeof v.brainAgentId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v.brainAgentId.trim()) ? v.brainAgentId.trim() : "",
    allowRemote: v.allowRemote === true,
    providerCost: v.providerCost === "free" ? "free" : "paid",
  };
}

/** Reads the saved settings from a user settings document. */
export function settingsFromUserDoc(doc: Record<string, unknown>): OpenClawSettings {
  return normalizeSettings(doc.openclaw);
}

/** localhost, 127.0.0.0/8 and ::1 only. (A name other than "localhost" is never trusted to resolve locally.) */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export type BaseUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** The Gateway address: http(s), no credentials, loopback unless the user allowed otherwise. */
export function checkBaseUrl(raw: string, allowRemote: boolean): BaseUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The OpenClaw address is not a valid URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "The OpenClaw address must start with http:// or https://." };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "Do not put credentials in the OpenClaw address; the token is stored in the vault." };
  if (!isLoopbackHost(url.hostname) && !allowRemote) {
    return { ok: false, reason: "The OpenClaw address is not on this machine (" + url.hostname + "). The Gateway token is a full operator credential, so only loopback is allowed unless you explicitly allow a remote host." };
  }
  return { ok: true, url };
}
