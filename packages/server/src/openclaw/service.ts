/**
 * OpenClawService: the settings, the client, the status, and the routing-brain hook the model router calls.
 *
 * The brain NEVER blocks a prompt: any failure or timeout returns null (the router then keeps its rule-based rating and
 * ranking) and records why. A decision is advice: the router still applies its own eligibility, quota, window and
 * permission checks, and nothing here can grant a permission.
 */
import type { ModelCandidate } from "../router/models.js";
import { looksAmbiguous } from "../router/ambiguity.js";
import type { Rating } from "../router/rate.js";
import { isStartingError, openClawDecide, toWireCandidates, type BrainResult } from "./brain.js";
import { globalRedactor } from "../vault/redactor.js";
import { OpenClawClient, OpenClawError } from "./client.js";
import { causeOfError, readPluginCause, type FailureCause } from "./causes.js";
import { TOOL_NAME, buildRouteArgs, DecisionWireError, parseRouteFacts } from "./decision-wire.js";
import { OPENCLAW_KEY_ID, checkBaseUrl, normalizeSettings, settingsFromUserDoc, type OpenClawSettings } from "./config.js";
import type { WireLimits } from "./policy.js";

export interface SecretVault {
  read(keyId: string): Promise<string | null>;
  write(keyId: string, secret: string): Promise<unknown>;
  delete(keyId: string): Promise<boolean>;
}

export interface OpenClawServiceDeps {
  /** The user settings document (read) and a whole-document write. */
  readUser: () => Record<string, unknown>;
  writeUser: (doc: Record<string, unknown>) => void;
  vault: SecretVault;
  /** The router's limits, for the policy (paid / local only). */
  limits?: () => { allowPaid: boolean; localOnly: boolean };
  /** Minutes left in an application's time window, when it has one. */
  winMinutes?: (app: string) => number | undefined;
  /** The application that did the previous task. */
  previousApp?: () => string | null;
  /** The plugin failure-diagnostics JSONL (vci-router config `diagnosticsFile`, or env VCI_ROUTER_DIAGNOSTICS): a failed decision then reports the plugin's own cause. */
  pluginDiagnosticsFile?: string;
  /** Tests only. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (level: "warn" | "error", message: string) => void;
  /** Send the warm-up call shortly after construction when the brain is enabled (default true). Tests may turn it off. */
  warmUpOnStart?: boolean;
  /** Deadline of the first real call after a warm-up that has not succeeded, and of the warm-up itself (defaults 20 s / 30 s). */
  coldStartTimeoutMs?: number;
  warmUpTimeoutMs?: number;
  /** While the Gateway says the agent is still starting: how long the warm-up keeps polling (default 3 min) and the first pause (default 1 s, doubling to 10 s). */
  startingMaxMs?: number;
  startingBackoffMs?: number;
  /** Nothing listening at all (connection refused): how long the warm-up waits for the port to open before giving up (default 45 s). */
  refusedMaxMs?: number;
}

export const COLD_START_TIMEOUT_MS = 90_000;
/** A timeout this long after the last answered decision may be a model server that was restarted: named `warming_up`, once. */
export const COLD_IDLE_MS = 2 * 60_000;
const WARMING_NOTE = "OpenClaw brain is warming up (warming_up: the model server is loading its prompt cache): rule-based routing used";
export const WARM_UP_TIMEOUT_MS = 90_000;
/** The Gateway answers HTTP 400 "has not completed startup inspection" for about a minute after it starts. */
export const STARTING_MAX_MS = 180_000;
/** A port that refuses connections for this long has nothing booting behind it: the Gateway listens within seconds of starting. */
export const REFUSED_MAX_MS = 45_000;
export const STARTING_BACKOFF_MS = 1_000;
const STARTING_BACKOFF_CAP_MS = 10_000;
/**
 * After a warm-up gave up because the Gateway could not be reached at all (no local brain installed, or `npm start`
 * without `npm run stack`), the next automatic try waits: 5 min, doubling, up to an hour. Without this every
 * prompt and every autopilot pass started another poll against a port nothing is listening on.
 */
const WARM_RETRY_BASE_MS = 5 * 60_000;
const WARM_RETRY_CAP_MS = 60 * 60_000;

/** OpenClaw's one-off model task tool, and how long one judgment may take on a CPU. */
export const JUDGE_TOOL = "llm-task";
export const JUDGE_TIMEOUT_MS = 30_000;
const JUDGE_RETRY_MS = 5 * 60_000;

/** The number in an `llm-task` answer: `details.json.choice`, or the JSON text in its content. */
export function judgedNumber(result: unknown): number | null {
  const r = result as { details?: { json?: { choice?: unknown } }; content?: Array<{ text?: unknown }> } | null;
  let choice: unknown = r?.details?.json?.choice;
  if (choice === undefined) {
    const text = r?.content?.map((c) => (typeof c.text === "string" ? c.text : "")).join("") ?? "";
    try { choice = (JSON.parse(text) as { choice?: unknown }).choice; } catch { return null; }
  }
  return typeof choice === "number" && Number.isInteger(choice) ? choice : null;
}

export interface OpenClawStatus {
  enabled: boolean;
  useBrain: boolean;
  useProvider: boolean;
  baseUrl: string;
  tokenConfigured: boolean;
  /** Result of the last explicit check (health, model list, decision tool). */
  health: { ok: boolean; at: number; latencyMs: number; error?: string } | null;
  /** The decision tool answered a probe: the vci-router plugin is reachable and allowed. null: never checked. */
  pluginReachable: boolean | null;
  models: string[];
  lastDecision: { at: number; latencyMs: number; intent: string; level: string; decision: string; reason: string } | null;
  /** `cause` (additive): the distinct failure cause when it is one of low_confidence, timeout, unreachable, invalid_reply, unsupported, circuit_open. */
  lastError: { at: number; kind: string; message: string; cause?: FailureCause } | null;
  /** Failed brain decisions by distinct cause since the server started. */
  failureCauses: Partial<Record<FailureCause, number>>;
  /**
   * The background warm-up of the routing worker's model: null = none sent yet.
   * "starting": the Gateway answered that the agent has not finished its startup inspection; the warm-up keeps polling
   * (`since` = when it began, `attempts` = calls so far) and prompts use the rule router meanwhile. Distinct from "failed".
   */
  warmUp: { state: "pending" | "starting" | "ok" | "failed"; at: number; latencyMs?: number; error?: string; since?: number; attempts?: number } | null;
  decisions: number;
  fallbacks: number;
}

const STARTING_NOTE = "OpenClaw brain is still starting (the Gateway has not finished its startup inspection): rule-based routing used";

export interface BrainAdvice {
  /** A level to rank by, when the model's differs from the rule-based one. */
  rating?: Rating;
  /** Put this application first: the user named it and it is eligible. */
  preferApp?: string;
  /** The request is unclear: the router asks the user instead of running anything. */
  needsInformation?: { reason: string };
  /** One line for the router's "thinking" log: what the brain decided, or why the rules were used. */
  note: string;
}

export class OpenClawService {
  private health: OpenClawStatus["health"] = null;
  private pluginReachable: boolean | null = null;
  private models: string[] = [];
  private lastDecision: OpenClawStatus["lastDecision"] = null;
  private lastError: OpenClawStatus["lastError"] = null;
  private failureCauses: Partial<Record<FailureCause, number>> = {};
  private decisions = 0;
  private fallbacks = 0;
  /** The last brain result, for tests and the status view. */
  lastResult: BrainResult | null = null;

  private warm: OpenClawStatus["warmUp"] = null;
  private warming: Promise<void> | null = null;
  private warmedUrl = "";
  /** Until when an unreachable Gateway is not polled again automatically (0 = no back-off). */
  private nextWarmAt = 0;
  private warmGiveUps = 0;
  /** The longer first-call deadline is used once per warm-up. */
  private coldAllowanceSpent = false;
  /** When a real prompt last got a decision (a warm-up does not count: it can answer while the first real call is still cold). */
  private answeredAt: number | null = null;
  private lastFailureUnreachable = false;
  /** One timeout per cold spell is called `warming_up`; the next one is a plain timeout. */
  private coldReported = false;
  /** Why the warm-up is polling: the Gateway's agent is starting, or the model is cold. */
  private warmingWhy: "starting" | "warming_up" = "starting";

  private judgeOffUntil = 0;
  /** Judgments the Gateway answered since the server started. */
  judged = 0;

  constructor(private readonly deps: OpenClawServiceDeps) {
    if (deps.warmUpOnStart !== false) {
      const t = setTimeout(() => { void this.warmUp(); }, 0);
      t.unref?.();
    }
  }

  /**
   * One cheap decision call in the background, so the worker loads its model before the first real prompt. Never blocks and
   * never throws; a failure is only recorded (in `warmUp` and the log, not as the last error). Resolves when done (tests await it).
   * No-op when the brain is off, or when this address is already warm or being warmed.
   */
  warmUp(opts: { rewarm?: boolean } = {}): Promise<void> {
    const run = async (): Promise<void> => {
      const s = this.settings();
      if (!s.enabled || !s.useBrain) return;
      if (this.warming !== null) return this.warming;
      if (this.warm?.state === "ok" && this.warmedUrl === s.baseUrl) return;
      // Backing off after the Gateway was unreachable: no new poll until the wait is over (a settings change or a new token clears it).
      if (opts.rewarm !== true && this.now() < this.nextWarmAt) return;
      await this.warmLoop(s, opts);
    };
    return run();
  }

  private async warmLoop(s: OpenClawSettings, opts: { rewarm?: boolean }): Promise<void> {
    if (this.warming !== null) return this.warming;
    if (this.warm?.state === "ok" && this.warmedUrl === s.baseUrl) return;
    this.warmedUrl = s.baseUrl;
    this.coldAllowanceSpent = false;
    const started = this.now();
    // A re-warm after a cold timeout: prompts take the rules at once until it has answered.
    this.warmingWhy = opts.rewarm === true ? "warming_up" : "starting";
    this.warm = opts.rewarm === true ? { state: "starting", at: started, since: started, attempts: 0, error: "warming_up" } : { state: "pending", at: started };
    const run = async (): Promise<void> => {
      const timeoutMs = this.deps.warmUpTimeoutMs ?? WARM_UP_TIMEOUT_MS;
      const maxMs = this.deps.startingMaxMs ?? STARTING_MAX_MS;
      let pause = this.deps.startingBackoffMs ?? STARTING_BACKOFF_MS;
      let attempts = 0;
      // When the port started refusing connections in this run (null while the Gateway has answered at all).
      let refusedSince: number | null = null;
      const refusedMaxMs = this.deps.refusedMaxMs ?? REFUSED_MAX_MS;
      try {
        // No token, no Gateway: polling an address that cannot authorize us would only retry for
        // minutes and log a failure in front of every prompt. Checked inside the run (not before
        // it starts) so a second caller sees `warming` at once instead of racing the token read.
        if ((await this.token()) === null) {
          this.warm = null;
          if (this.warmedUrl === s.baseUrl) this.warmedUrl = "";
          return;
        }
        for (;;) {
          attempts++;
          try {
            const reply = await this.client(timeoutMs).invokeTool(TOOL_NAME, buildRouteArgs({ request: "hello", apps: [] }), { timeoutMs });
            // HTTP 200 with an `unavailable` outcome is not a warm model.
            try {
              parseRouteFacts(reply, []);
            } catch (e) {
              if (e instanceof DecisionWireError && e.code === "unavailable") throw e;
            }
            this.warm = { state: "ok", at: this.now(), latencyMs: this.now() - started };
            this.nextWarmAt = 0;
            this.warmGiveUps = 0;
            return;
          } catch (err) {
            const message = String((err as Error)?.message ?? err).slice(0, 300);
            // A cold model times out: keep asking (the server fills its prompt cache meanwhile) instead of giving up.
            const cold = this.deps.warmUpOnStart !== false && causeOfError(err, readPluginCause(this.diagnosticsFile(), "hello", started - 1_000)) === "timeout";
            if (cold) this.warmingWhy = "warming_up";
            if (!cold && !isStartingError(err)) {
              this.warm = { state: "failed", at: this.now(), latencyMs: this.now() - started, error: message };
              this.deps.log?.("warn", "OpenClaw warm-up failed: " + message);
              return;
            }
            const waited = this.now() - started;
            // Nothing listening at all (connection refused): the Gateway may still be booting, but it listens within seconds of
            // starting; waiting the full startup budget for a port nothing opens only delays routing on the rules.
            const nothingListening = !cold && err instanceof OpenClawError && err.kind === "network";
            if (nothingListening) refusedSince ??= this.now();
            else refusedSince = null;
            const refusedFor = nothingListening && refusedSince !== null ? this.now() - refusedSince : 0;
            if (waited >= maxMs || refusedFor >= refusedMaxMs) {
              const gaveUpRefused = refusedFor >= refusedMaxMs && waited < maxMs;
              this.warm = { state: "failed", at: this.now(), latencyMs: waited, error: gaveUpRefused ? "Nothing is listening at " + s.baseUrl + " after " + Math.round(refusedFor / 1000) + " s: " + message : (cold ? "The model was still warming up after " : "The Gateway's brain agent was still starting after ") + Math.round(waited / 1000) + " s: " + message };
              // Nothing listening at all: wait longer before the next automatic try instead of polling again on every prompt.
              if (nothingListening) {
                this.warmGiveUps += 1;
                const wait = Math.min(WARM_RETRY_CAP_MS, WARM_RETRY_BASE_MS * 2 ** Math.min(4, this.warmGiveUps - 1));
                this.nextWarmAt = this.now() + wait;
                this.deps.log?.("warn", "OpenClaw warm-up gave up: nothing is running at " + s.baseUrl + ". That Gateway is optional: your provider key and the rules choose the models without it (next look in " + Math.round(wait / 60_000) + " min)");
              } else {
                this.deps.log?.("warn", "OpenClaw warm-up gave up: " + message);
              }
              return;
            }
            // Nothing listening at all is said once, when the tries end: most people run without the Gateway.
            if (this.warm?.state !== "starting" && !nothingListening) this.deps.log?.("warn", cold ? "OpenClaw brain is warming up (the model did not answer in time); polling." : "OpenClaw brain is still starting (the Gateway has not finished its startup inspection); polling.");
            this.warm = { state: "starting", at: this.now(), since: started, attempts, error: message };
            await new Promise<void>((resolve) => { const t = setTimeout(resolve, Math.min(pause, Math.max(1, maxMs - waited))); t.unref?.(); });
            pause = Math.min(pause * 2, STARTING_BACKOFF_CAP_MS);
            // Switched off or pointed elsewhere while waiting: stop polling.
            const now = this.settings();
            if (!now.enabled || !now.useBrain || now.baseUrl !== this.warmedUrl) { this.warm = null; return; }
          }
        }
      } finally {
        this.warming = null;
      }
    };
    this.warming = run();
    return this.warming;
  }

  private diagnosticsFile(): string | undefined {
    return this.deps.pluginDiagnosticsFile ?? process.env.VCI_ROUTER_DIAGNOSTICS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  settings(): OpenClawSettings {
    return settingsFromUserDoc(this.deps.readUser());
  }

  /** Saves a partial update to the user settings (a bad address is rejected, not saved). The token is not part of it. */
  update(patch: Partial<OpenClawSettings>, opts: { warm?: boolean } = {}): OpenClawSettings {
    const next = normalizeSettings({ ...this.settings(), ...patch });
    const check = checkBaseUrl(next.baseUrl, next.allowRemote);
    if (!check.ok) throw new OpenClawError("config", check.reason);
    const doc = this.deps.readUser();
    this.deps.writeUser({ ...doc, openclaw: next });
    // A changed address or switch is a fresh start: no back-off from an earlier unreachable Gateway.
    this.nextWarmAt = 0;
    this.warmGiveUps = 0;
    // A caller that is about to store a token passes warm: false and calls warmUp() itself once the token is in the vault.
    if (opts.warm !== false && next.enabled && next.useBrain && this.deps.warmUpOnStart !== false) void this.warmUp();
    return next;
  }

  async token(): Promise<string | null> {
    const t = await this.deps.vault.read(OPENCLAW_KEY_ID);
    if (t !== null && t !== undefined && t !== "") globalRedactor.addSecret(t); // never in a log or an error body
    return t;
  }

  async setToken(secret: string): Promise<void> {
    if (secret !== "") globalRedactor.addSecret(secret);
    await this.deps.vault.write(OPENCLAW_KEY_ID, secret);
    // A new token (the Gateway was just configured or restarted): allow an immediate warm-up again.
    this.nextWarmAt = 0;
    this.warmGiveUps = 0;
    this.warmedUrl = "";
    if (this.warm?.state === "failed") this.warm = null;
  }

  async clearToken(): Promise<boolean> {
    return this.deps.vault.delete(OPENCLAW_KEY_ID);
  }

  /**
   * One short judgment by the local model, run by the Gateway (OpenClaw's `llm-task` tool): which of the options fits.
   * undefined: OpenClaw cannot be asked (off, no token, the tool not allowed or no usable answer), so the caller asks the
   * model itself. A tool the Gateway does not allow is not asked again for a while.
   */
  async judge(system: string, question: string, options: string[]): Promise<number | undefined> {
    const s = this.settings();
    if (!s.enabled || !s.useBrain || this.now() < this.judgeOffUntil) return undefined;
    try {
      const reply = await this.client(JUDGE_TIMEOUT_MS).invokeTool(JUDGE_TOOL, {
        prompt: system + "\n" + question + "\n" + options.map((o, i) => i + 1 + ". " + o.slice(0, 200)).join("\n") + '\nAnswer as {"choice": <number>}.',
        schema: { type: "object", properties: { choice: { type: "integer", minimum: 1, maximum: options.length } }, required: ["choice"], additionalProperties: false },
        temperature: 0,
        maxTokens: 24,
        timeoutMs: JUDGE_TIMEOUT_MS - 2000,
      }, { timeoutMs: JUDGE_TIMEOUT_MS });
      const n = judgedNumber(reply);
      if (n === null || n < 1 || n > options.length) throw new Error("no number in the answer");
      this.judged++;
      return n - 1;
    } catch (err) {
      this.judgeOffUntil = this.now() + JUDGE_RETRY_MS;
      // A Gateway that is not running is no news here: the warm-up already said so.
      if (!(err instanceof OpenClawError && err.kind === "network")) this.deps.log?.("warn", "OpenClaw could not judge (the local model is asked directly): " + String((err as Error)?.message ?? err).slice(0, 200));
      return undefined;
    }
  }

  /** A client for the current settings. Throws OpenClawError("config") for an address that is not allowed. */
  client(timeoutMs?: number): OpenClawClient {
    const s = this.settings();
    return new OpenClawClient({ baseUrl: s.baseUrl, getToken: () => this.token(), allowRemote: s.allowRemote, agentId: s.brainAgentId, timeoutMs: timeoutMs ?? 10_000, ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}) });
  }

  /** Whether the Gateway may be offered as a model provider: enabled, switched on, configured (a token is stored). */
  providerActive(): boolean {
    const s = this.settings();
    return s.enabled && s.useProvider;
  }

  noteError(err: unknown, cause: FailureCause | null = null): void {
    const kind = err instanceof OpenClawError ? err.kind : "error";
    const c = cause ?? causeOfError(err);
    this.lastError = { at: this.now(), kind, message: String((err as Error)?.message ?? err).slice(0, 300), ...(c !== null ? { cause: c } : {}) };
    if (c !== null) this.failureCauses[c] = (this.failureCauses[c] ?? 0) + 1;
    // A Gateway that is not running is optional, not a problem: the Brain page and the end of the warm-up say so.
    if (kind !== "network") this.deps.log?.("warn", "OpenClaw: " + this.lastError.kind + (c !== null ? " [" + c + "]" : "") + ": " + this.lastError.message);
  }

  /** Health, model list and a decision probe, on the user's request. Never throws. */
  async check(): Promise<OpenClawStatus> {
    const s = this.settings();
    try {
      const client = this.client(5_000);
      const h = await client.health({ timeoutMs: 5_000 });
      this.health = { ok: h.ok, at: this.now(), latencyMs: h.latencyMs, ...(h.error !== undefined ? { error: h.error } : {}) };
      if (!h.ok) this.noteError(new OpenClawError("network", h.error ?? "unreachable"));
      else {
        // The model list (/v1/models) belongs to the chat-completions endpoint, which a routing-only Gateway leaves off:
        // asked for only when the Gateway is used as a model provider, so its absence is not reported as a problem.
        if (s.useProvider) {
          try {
            this.models = (await client.models({ timeoutMs: 5_000 })).map((m) => m.id);
          } catch (err) {
            this.models = [];
            this.noteError(err);
          }
        } else {
          this.models = [];
        }
        try {
          await client.invokeTool(TOOL_NAME, buildRouteArgs({ request: "hello", apps: [] }), { timeoutMs: s.timeoutMs * 2 });
          this.pluginReachable = true;
        } catch (err) {
          this.pluginReachable = false;
          this.noteError(err);
        }
      }
    } catch (err) {
      this.health = { ok: false, at: this.now(), latencyMs: 0, error: (err as Error).message };
      this.noteError(err);
    }
    return this.status();
  }

  async status(): Promise<OpenClawStatus> {
    const s = this.settings();
    let tokenConfigured = false;
    try {
      tokenConfigured = (await this.token()) !== null;
    } catch { /* an unreadable vault is "not configured" */ }
    return {
      enabled: s.enabled, useBrain: s.useBrain, useProvider: s.useProvider, baseUrl: s.baseUrl, tokenConfigured,
      warmUp: this.warm, health: this.health, pluginReachable: this.pluginReachable, models: this.models, lastDecision: this.lastDecision,
      lastError: this.lastError, failureCauses: { ...this.failureCauses }, decisions: this.decisions, fallbacks: this.fallbacks,
    };
  }

  /**
   * The model router's brain hook. Null: use the rules (off, not configured, failed, or too slow); the reason is recorded.
   * Never throws.
   */
  async advise(input: { prompt: string; rating: Rating; queue: ModelCandidate[] }): Promise<BrainAdvice | null> {
    const s = this.settings();
    if (!s.enabled || !s.useBrain) return null;
    const started = this.now();
    // The Gateway is still starting the agent (the warm-up is polling): never wait, the rules decide at once.
    if (this.warm?.state === "starting" && this.warming !== null) {
      this.fallbacks++;
      if (this.warmingWhy !== "warming_up") return { note: STARTING_NOTE };
      this.failureCauses.warming_up = (this.failureCauses.warming_up ?? 0) + 1;
      return { note: WARMING_NOTE };
    }
    try {
      const limits = this.deps.limits?.() ?? { allowPaid: false, localOnly: false };
      const wireLimits: WireLimits = { paid: limits.allowPaid, local_only: limits.localOnly, direct_edit: true };
      const candidates = toWireCandidates(input.queue, this.deps.winMinutes);
      // The client enforces the deadline (timeoutMs covers connect, headers and body). A cold worker loads its model on the
      // first call (10-17 s): when a warm-up was sent and has not succeeded yet, the first real call gets a longer deadline, once.
      let deadline = s.timeoutMs;
      if (this.warm !== null && (this.warm.state !== "ok" || this.answeredAt === null) && !this.coldAllowanceSpent) {
        deadline = Math.max(s.timeoutMs, this.deps.coldStartTimeoutMs ?? COLD_START_TIMEOUT_MS);
        this.coldAllowanceSpent = true;
      }
      const result: BrainResult = await openClawDecide(this.client(deadline), input.prompt, candidates, { limits: wireLimits, previous: this.deps.previousApp?.() ?? null }, { timeoutMs: deadline, ...(this.deps.now !== undefined ? { now: this.deps.now } : {}) });
      this.decisions++;
      this.answeredAt = this.now();
      this.lastFailureUnreachable = false;
      this.coldReported = false;
      this.nextWarmAt = 0;
      this.warmGiveUps = 0;
      if (this.warm?.state !== "ok") this.warm = { state: "ok", at: this.now(), latencyMs: result.latencyMs };
      this.lastResult = result;
      const d = result.decision;
      this.lastDecision = { at: this.now(), latencyMs: result.latencyMs, intent: d.intent, level: d.level, decision: d.decision, reason: d.reason };
      // "Needs information" asks the user and runs nothing: only when the request text itself reads as vague or
      // contradictory (router/ambiguity.ts). A model misreading a plain instruction must not stop the turn.
      const unclearIgnored = d.decision === "needs_information" && !looksAmbiguous(input.prompt);
      const advice: BrainAdvice = {
        note: "OpenClaw brain (" + result.latencyMs + " ms): " + d.intent + ", " + d.level + ", " + d.decision + " (" + d.reason + ")" + (d.decision === "refuse" ? "; advisory only, the router still tries" : d.decision === "needs_information" ? "; asking you before anything runs (say \"just do it\" to skip)" : "") + (unclearIgnored ? "; unclear label ignored: the request reads clearly" : ""),
        ...(d.decision === "needs_information" && !unclearIgnored ? { needsInformation: { reason: d.reason } } : {}),
      };
      if ((result.facts.level === "easy" || result.facts.level === "medium" || result.facts.level === "hard") && result.facts.level !== input.rating.level) {
        advice.rating = { level: result.facts.level, confidence: 0.8, why: ["OpenClaw brain: " + d.intent] };
      }
      if ((result.guard?.baseReason ?? d.reason) === "requested_application" && d.ranking[0] !== undefined) advice.preferApp = d.ranking[0].app;
      return advice;
    } catch (err) {
      this.fallbacks++;
      // "Still starting" is only a promise that something is polling for the Gateway to come up. With the
      // warm-up switched off nothing ever will, so an unreachable Gateway is a real failure there and its
      // cause (unreachable, timeout) is recorded like any other.
      if (isStartingError(err) && this.deps.warmUpOnStart !== false) {
        // Not an error of the brain: the Gateway is still starting its agent. Poll in the background; this prompt uses the rules.
        const detail = String((err as Error).message).slice(0, 300);
        if (this.warming === null) {
          // A warm-up that already gave up on an unreachable Gateway is not restarted on every prompt: the back-off decides.
          if (this.now() < this.nextWarmAt) {
            const left = Math.max(1, Math.round((this.nextWarmAt - this.now()) / 60_000));
            return { note: "OpenClaw brain unavailable (the Gateway at " + s.baseUrl + " is not answering; next try in about " + left + " min): rule-based routing used" };
          }
          this.warm = null; this.warmedUrl = ""; void this.warmUp();
        } else this.warm = { state: "starting", at: this.now(), since: started, attempts: 1, error: detail };
        return { note: STARTING_NOTE };
      }
      // The plugin's own record (when it wrote one for this request) is more exact than the host reason.
      let cause = causeOfError(err, readPluginCause(this.diagnosticsFile(), input.prompt, started - 1_000));
      // A timeout while the model may be cold (first real call, long idle, or it was just unreachable): warming up, and warmed in the background.
      const cold = cause === "timeout" && this.warm !== null && !this.coldReported && (this.answeredAt === null || this.lastFailureUnreachable || this.now() - this.answeredAt > COLD_IDLE_MS);
      this.lastFailureUnreachable = cause === "unreachable";
      if (cold) {
        cause = "warming_up";
        this.coldReported = true;
      }
      this.noteError(err, cause);
      if (cold && this.deps.warmUpOnStart !== false && this.warming === null) {
        this.warm = null;
        this.warmedUrl = "";
        void this.warmUp({ rewarm: true });
      }
      const kind = cause ?? (err instanceof OpenClawError ? err.kind : "error");
      return { note: "OpenClaw brain unavailable (" + kind + ", " + (this.now() - started) + " ms): rule-based routing used" };
    }
  }
}
