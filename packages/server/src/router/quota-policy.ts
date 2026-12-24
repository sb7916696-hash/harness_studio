/**
 * Quota-aware execution policy (Phase 9 D). Pure, with an injected clock. Complements window-scheduler.ts
 * (time windows) and availability.ts (failure classification); it adds what they do not model:
 *
 *  - SCOPES: a limit belongs to an application, a provider, an account, a model, a session or an API key.
 *    Not every time limit is a model quota: a session that expired needs a new session, not a rested model.
 *  - a SNAPSHOT of what is known (window, remaining requests/tokens, reset, rate limit, concurrent sessions,
 *    session expiry) with the evidence it came from. Nothing is invented: a missing figure stays `null`,
 *    and unknown evidence gets the conservative policy (`checkFit` says "unknown", never "yes").
 *  - a pre-start FIT CHECK with an estimated duration/usage and a safety margin;
 *  - usage evidence kept in a `QuotaLedger` (what Harness-Studio itself sent/observed) with rolling windows.
 *
 * Estimates are defaults, labelled `assumed`; a caller's own numbers or a learned estimate replace them.
 */
import type { Availability } from "./availability.js";
import type { Level } from "./levels.js";
import { DEFAULT_SAFETY_MARGIN_MS, MINUTE } from "./window-scheduler.js";

export type QuotaScope = "application" | "provider" | "account" | "model" | "session" | "api-key";

export type QuotaEvidence = "provider-header" | "app-reported" | "observed" | "assumed" | "none";

/** What is known about one limit, at one moment. Every figure is nullable: null = not known (never "unlimited"). */
export interface QuotaSnapshot {
  scope: QuotaScope;
  /** The thing that is limited: an app id, provider id, account id, model key, session id or key id. */
  subject: string;
  observedAt: number;
  evidence: QuotaEvidence;
  windowMinutes: number | null;
  windowStartedAt: number | null;
  remainingRequests: number | null;
  remainingTokens: number | null;
  /** Epoch ms when the allowance renews; null when not known. */
  resetAt: number | null;
  /** Requests per minute, when a limit is known. */
  rateLimitPerMin: number | null;
  concurrent: { active: number; max: number } | null;
  /** Epoch ms when a login/session ends; null when not known. */
  sessionExpiresAt: number | null;
  /** The app said this allowance is used up. */
  exhausted: boolean;
}

export const emptySnapshot = (scope: QuotaScope, subject: string, now: number): QuotaSnapshot => ({ scope, subject, observedAt: now, evidence: "none", windowMinutes: null, windowStartedAt: null, remainingRequests: null, remainingTokens: null, resetAt: null, rateLimitPerMin: null, concurrent: null, sessionExpiresAt: null, exhausted: false });

export interface UsageEstimate {
  minutes: number;
  requests: number;
  tokens: number;
  /** Always "assumed" for the defaults below: they are configuration, not measurements. */
  basis: "assumed" | "caller" | "learned";
}

/** Default estimates per class. Configuration, not data about any provider; a caller's own estimate replaces them. */
export const DEFAULT_USAGE: Readonly<Record<Level, Omit<UsageEstimate, "basis">>> = {
  low: { minutes: 2, requests: 2, tokens: 8_000 },
  medium: { minutes: 8, requests: 8, tokens: 40_000 },
  high: { minutes: 20, requests: 20, tokens: 120_000 },
  max: { minutes: 40, requests: 40, tokens: 300_000 },
  extra: { minutes: 75, requests: 70, tokens: 600_000 },
};

export function estimateUsage(level: Level, override?: Partial<Omit<UsageEstimate, "basis">>, table: Readonly<Record<Level, Omit<UsageEstimate, "basis">>> = DEFAULT_USAGE): UsageEstimate {
  const base = table[level];
  const given = override !== undefined && Object.values(override).some((v) => typeof v === "number");
  return { minutes: override?.minutes ?? base.minutes, requests: override?.requests ?? base.requests, tokens: override?.tokens ?? base.tokens, basis: given ? "caller" : "assumed" };
}

export type Fit = "yes" | "no" | "unknown";

export interface FitResult {
  fit: Fit;
  /** Why it does not fit (hard limits). */
  blockers: string[];
  /** Why it might not (unknown figures, tight margins): proceed only with checkpoints. */
  warnings: string[];
  /** When progress should be saved by, if a time limit is known and shorter than the task. */
  checkpointBy: number | null;
  /** Earliest time something blocking renews, when known. */
  retryAt: number | null;
}

export interface FitOptions {
  safetyMarginMs?: number;
  /** Whether work can be checkpointed and continued elsewhere. Unknown limits are acceptable only then. */
  canCheckpoint?: boolean;
}

const when = (t: number): string => new Date(t).toISOString();

/**
 * Whether a task of this estimate fits every known limit. A used-up or too-small limit is a blocker. A limit with
 * unknown figures is a warning, and `fit` is "unknown" (never "yes") when ALL evidence is missing or assumed.
 */
export function checkFit(snapshots: QuotaSnapshot[], est: UsageEstimate, now: number, opts: FitOptions = {}): FitResult {
  const margin = opts.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS;
  const need = est.minutes * MINUTE;
  const blockers: string[] = [];
  const warnings: string[] = [];
  let checkpointBy: number | null = null;
  let retryAt: number | null = null;
  let known = 0;
  const block = (msg: string, reset: number | null): void => {
    blockers.push(msg);
    if (reset !== null && reset > now) retryAt = retryAt === null ? reset : Math.min(retryAt, reset);
  };
  for (const s of snapshots) {
    const tag = s.scope + " " + s.subject;
    const trusted = s.evidence === "provider-header" || s.evidence === "app-reported" || s.evidence === "observed";
    if (s.resetAt !== null && s.resetAt <= now) {
      // The period it describes has ended: the figures are stale, not blocking.
      warnings.push(tag + ": its renewal time has passed, figures are stale");
      continue;
    }
    if (s.exhausted) {
      block(tag + " is used up" + (s.resetAt !== null ? ", renews " + when(s.resetAt) : ", renewal time not known"), s.resetAt);
      known++;
      continue;
    }
    if (s.sessionExpiresAt !== null) {
      known++;
      const left = s.sessionExpiresAt - now;
      if (left <= 0) block(tag + " session has expired", null);
      else if (left < need + margin) {
        warnings.push(tag + " session ends in " + Math.round(left / MINUTE) + " min, task needs about " + est.minutes);
        checkpointBy = Math.min(checkpointBy ?? Infinity, s.sessionExpiresAt - margin);
      }
    }
    if (s.concurrent !== null) {
      known++;
      if (s.concurrent.active >= s.concurrent.max) block(tag + " has no free concurrent session (" + s.concurrent.active + "/" + s.concurrent.max + ")", null);
    }
    if (s.remainingRequests !== null) {
      known++;
      if (s.remainingRequests < est.requests) block(tag + " has " + s.remainingRequests + " requests left, task needs about " + est.requests, s.resetAt);
      else if (s.remainingRequests < est.requests * 1.25) warnings.push(tag + " has only " + s.remainingRequests + " requests left, close to the estimate " + est.requests);
    }
    if (s.remainingTokens !== null) {
      known++;
      if (s.remainingTokens < est.tokens) block(tag + " has " + s.remainingTokens + " tokens left, task needs about " + est.tokens, s.resetAt);
      else if (s.remainingTokens < est.tokens * 1.25) warnings.push(tag + " has only " + s.remainingTokens + " tokens left, close to the estimate " + est.tokens);
    }
    if (s.windowMinutes !== null && s.windowStartedAt !== null) {
      known++;
      const left = s.windowStartedAt + s.windowMinutes * MINUTE - now;
      if (left <= margin) block(tag + " time window ends in " + Math.max(0, Math.round(left / MINUTE)) + " min (margin " + Math.round(margin / MINUTE) + ")", s.windowStartedAt + s.windowMinutes * MINUTE);
      else if (left < need + margin) {
        warnings.push(tag + " time window (" + Math.round(left / MINUTE) + " min left) is shorter than the task (about " + est.minutes + " min)");
        checkpointBy = Math.min(checkpointBy ?? Infinity, s.windowStartedAt + s.windowMinutes * MINUTE - margin);
      }
    }
    if (!trusted) warnings.push(tag + ": no reliable evidence (" + s.evidence + ")");
    if (trusted && s.remainingRequests === null && s.remainingTokens === null && s.windowMinutes === null && s.sessionExpiresAt === null && s.concurrent === null) warnings.push(tag + ": nothing about what is left is known");
  }
  if (blockers.length > 0) return { fit: "no", blockers, warnings, checkpointBy, retryAt };
  if (known === 0) {
    warnings.push("no quota figure is known: conservative policy (progress is saved often, an alternative is kept ready)");
    return { fit: "unknown", blockers, warnings, checkpointBy, retryAt };
  }
  // A time limit shorter than the task is only acceptable when progress can be saved.
  if (checkpointBy !== null && opts.canCheckpoint === false) {
    blockers.push("a limit ends before the task and progress cannot be saved");
    return { fit: "no", blockers, warnings, checkpointBy, retryAt };
  }
  return { fit: "yes", blockers, warnings, checkpointBy, retryAt };
}

// ---------------------------------------------------------------------------------------------
// Which scope a failure belongs to
// ---------------------------------------------------------------------------------------------

export interface ScopedFailure {
  scope: QuotaScope;
  /** What to set aside: "model" rests one model, "provider" and "account" the whole provider, "application" the app, "session" nothing (open a new session). */
  rests: "model" | "provider" | "application" | "none";
  reason: string;
  /** Epoch ms when it clears, only when the failure said so. */
  until: number | null;
}

const SESSION_RE = /session (?:has )?(?:expired|timed out|ended|invalid|closed)|login expired|token expired|re-?authenticate|conversation (?:is )?(?:full|too long)|too many (?:open )?(?:sessions|chats)|concurrent (?:session|request)s? limit/i;
const KEY_RE = /api[ -]?key|invalid key|key (?:revoked|disabled|limit)/i;
const ACCOUNT_RE = /account|billing|credits?|payment|subscription|plan limit|organi[sz]ation/i;
const MODEL_RE = /model[^.]{0,40}(?:unavailable|not available|overloaded|deprecated|not found|no access)|per-model|this model/i;
const APP_RE = /app(?:lication)? (?:is )?(?:down|unavailable|crashed|not responding|closed)|desktop app|window (?:not found|closed)/i;

/**
 * Reads WHICH limit a failure is, so the right thing is set aside. Unknown wording is the application's: the
 * conservative choice (a model is not blamed, and the account is not condemned, on a guess).
 */
export function scopeOfFailure(input: { state?: Availability | "failed" | undefined; detail: string; resetAt?: number | null }): ScopedFailure {
  const d = input.detail;
  const until = input.resetAt ?? null;
  if (SESSION_RE.test(d)) return { scope: "session", rests: "none", reason: "the session ended: a new session is needed, no model is at fault", until };
  if (input.state === "BILLING_REQUIRED") return { scope: "account", rests: "provider", reason: "billing or credits: the account's", until };
  if (input.state === "AUTH") return { scope: KEY_RE.test(d) ? "api-key" : "account", rests: "provider", reason: KEY_RE.test(d) ? "the API key was refused" : "not signed in", until };
  if (input.state === "CAPABILITY_MISMATCH") return { scope: "model", rests: "model", reason: "this account cannot use the model", until };
  if (input.state === "CONTEXT_LIMIT") return { scope: "model", rests: "none", reason: "the request is too large for this model: another model with room takes it", until };
  if (KEY_RE.test(d)) return { scope: "api-key", rests: "provider", reason: "the API key's limit", until };
  if (MODEL_RE.test(d)) return { scope: "model", rests: "model", reason: "the model's own limit or availability", until };
  if (ACCOUNT_RE.test(d)) return { scope: "account", rests: "provider", reason: "the account's allowance", until };
  if (APP_RE.test(d)) return { scope: "application", rests: "application", reason: "the application is not reachable", until };
  if (input.state === "QUOTA_EXHAUSTED") return { scope: "application", rests: "application", reason: "an allowance is used up and its owner is not named: the whole application is set aside (conservative)", until };
  if (input.state === "RATE_LIMITED") return { scope: "model", rests: "model", reason: "per-minute rate limit: the model rests briefly", until };
  if (input.state === "BUSY") return { scope: "provider", rests: "model", reason: "provider busy: this model rests, others may answer", until };
  return { scope: "application", rests: "application", reason: "unclassified failure: the application is set aside (conservative)", until };
}

/** The key the router's rest map uses for a scoped failure (`agent/model` or `agent/*`), or null for "none". */
export function restKeyFor(f: ScopedFailure, who: { appId: string; modelKey: string }): string | null {
  if (f.rests === "none") return null;
  if (f.rests === "model") return who.modelKey;
  return who.appId + "/*";
}

// ---------------------------------------------------------------------------------------------
// Usage evidence
// ---------------------------------------------------------------------------------------------

export interface KnownLimit {
  scope: QuotaScope;
  subject: string;
  /** What the app/provider/user stated. Only stated figures are ever used. */
  maxRequests?: number;
  maxTokens?: number;
  windowMinutes?: number;
  rateLimitPerMin?: number;
  maxConcurrent?: number;
  sessionExpiresAt?: number;
  evidence: Exclude<QuotaEvidence, "none">;
}

interface UsageEvent {
  at: number;
  requests: number;
  tokens: number;
}

/**
 * Keeps usage Harness-Studio itself observed per scope+subject and turns it, with the limits that were STATED, into
 * snapshots. Without a stated limit there is no remaining figure: the snapshot says "none", not "plenty".
 */
/** What a provider's response headers said about one scope (kept until its own reset time). */
interface ReportedLimit {
  requests?: { limit?: number; remaining?: number; resetAt?: number };
  tokens?: { limit?: number; remaining?: number; resetAt?: number };
  at: number;
}

/** The shape providers' `onRateLimit` hook delivers (packages/providers/src/rate-limit.ts), restated so this file stays dependency-free. */
export interface RateLimitObservation {
  status: number;
  requests?: { limit?: number; remaining?: number; resetAt?: number };
  tokens?: { limit?: number; remaining?: number; resetAt?: number };
  retryAfterAt?: number;
  observedAt: number;
}

export class QuotaLedger {
  private readonly reported = new Map<string, ReportedLimit>();
  private readonly usage = new Map<string, UsageEvent[]>();
  private readonly limits = new Map<string, KnownLimit>();
  private readonly active = new Map<string, Set<string>>();
  private readonly used = new Map<string, number>();

  private static key(scope: QuotaScope, subject: string): string {
    return scope + ":" + subject;
  }

  setLimit(limit: KnownLimit): void {
    this.limits.set(QuotaLedger.key(limit.scope, limit.subject), limit);
  }

  clearLimit(scope: QuotaScope, subject: string): void {
    this.limits.delete(QuotaLedger.key(scope, subject));
  }

  /**
   * A provider response's documented rate-limit headers (evidence "provider-header"). The reported remaining figures replace the
   * computed ones until their own reset time passes. A 429 with `retry-after`, or a reported 0 with a reset time, marks the scope used up
   * until then. Nothing the provider did not send is filled in.
   */
  observeRateLimit(scope: QuotaScope, subject: string, o: RateLimitObservation): void {
    const k = QuotaLedger.key(scope, subject);
    const r: ReportedLimit = { at: o.observedAt, ...(o.requests !== undefined ? { requests: o.requests } : {}), ...(o.tokens !== undefined ? { tokens: o.tokens } : {}) };
    if (r.requests !== undefined || r.tokens !== undefined) this.reported.set(k, r);
    if (o.status === 429 && o.retryAfterAt !== undefined && o.retryAfterAt > o.observedAt) this.markExhausted(scope, subject, o.observedAt, o.retryAfterAt);
    else {
      const zero = [o.requests, o.tokens].filter((x) => x !== undefined && x.remaining === 0 && x.resetAt !== undefined && x.resetAt > o.observedAt) as Array<{ resetAt: number }>;
      if (zero.length > 0) this.markExhausted(scope, subject, o.observedAt, Math.max(...zero.map((z) => z.resetAt)));
    }
  }

  /** The app or provider said this scope is used up (until `resetAt` when it told). */
  markExhausted(scope: QuotaScope, subject: string, now: number, resetAt: number | null): void {
    this.used.set(QuotaLedger.key(scope, subject), resetAt ?? now + 60 * MINUTE);
  }

  record(scope: QuotaScope, subject: string, at: number, usage: { requests?: number; tokens?: number }): void {
    const k = QuotaLedger.key(scope, subject);
    const list = this.usage.get(k) ?? [];
    list.push({ at, requests: usage.requests ?? 1, tokens: usage.tokens ?? 0 });
    this.usage.set(k, list.slice(-5_000));
  }

  sessionOpened(scope: QuotaScope, subject: string, sessionId: string): void {
    const k = QuotaLedger.key(scope, subject);
    const s = this.active.get(k) ?? new Set<string>();
    s.add(sessionId);
    this.active.set(k, s);
  }

  sessionClosed(scope: QuotaScope, subject: string, sessionId: string): void {
    this.active.get(QuotaLedger.key(scope, subject))?.delete(sessionId);
  }

  snapshot(scope: QuotaScope, subject: string, now: number): QuotaSnapshot {
    const k = QuotaLedger.key(scope, subject);
    const lim = this.limits.get(k);
    const snap = emptySnapshot(scope, subject, now);
    const exhaustedUntil = this.used.get(k);
    if (exhaustedUntil !== undefined) {
      if (exhaustedUntil > now) {
        snap.exhausted = true;
        snap.resetAt = exhaustedUntil;
        snap.evidence = "observed";
      } else this.used.delete(k);
    }
    const events = this.usage.get(k) ?? [];
    const rep = this.reported.get(k);
    const repLive = rep !== undefined && [rep.requests?.resetAt, rep.tokens?.resetAt].every((t) => t === undefined || t > now);
    if (rep !== undefined && !repLive) this.reported.delete(k);
    const applyReported = (): void => {
      if (!repLive || rep === undefined) return;
      if (rep.requests?.remaining !== undefined) snap.remainingRequests = rep.requests.remaining;
      if (rep.tokens?.remaining !== undefined) snap.remainingTokens = rep.tokens.remaining;
      const resets = [rep.requests?.resetAt, rep.tokens?.resetAt].filter((t): t is number => t !== undefined);
      if (resets.length > 0 && snap.resetAt === null) snap.resetAt = Math.max(...resets);
      if (!snap.exhausted) snap.evidence = "provider-header";
      snap.observedAt = rep.at;
    };
    if (lim === undefined) {
      if (events.length > 0 && !snap.exhausted) snap.evidence = "observed";
      applyReported();
      return snap;
    }
    if (!snap.exhausted) snap.evidence = lim.evidence;
    if (lim.sessionExpiresAt !== undefined) snap.sessionExpiresAt = lim.sessionExpiresAt;
    if (lim.rateLimitPerMin !== undefined) snap.rateLimitPerMin = lim.rateLimitPerMin;
    if (lim.maxConcurrent !== undefined) snap.concurrent = { active: this.active.get(k)?.size ?? 0, max: lim.maxConcurrent };
    const windowMs = lim.windowMinutes !== undefined ? lim.windowMinutes * MINUTE : null;
    // Fixed windows that start at a real first use: a use after the window's end starts the next one.
    let inWindow = events;
    if (windowMs !== null) {
      let start: number | null = null;
      for (const e of events) if (start === null || e.at >= start + windowMs) start = e.at;
      const first = start !== null && now < start + windowMs ? start : null;
      inWindow = first === null ? [] : events.filter((e) => e.at >= first);
      snap.windowMinutes = lim.windowMinutes ?? null;
      snap.windowStartedAt = first;
      if (first !== null && snap.resetAt === null) snap.resetAt = first + windowMs;
    }
    const sum = (f: (e: UsageEvent) => number): number => inWindow.reduce((a, e) => a + f(e), 0);
    if (lim.maxRequests !== undefined) snap.remainingRequests = Math.max(0, lim.maxRequests - sum((e) => e.requests));
    if (lim.maxTokens !== undefined) snap.remainingTokens = Math.max(0, lim.maxTokens - sum((e) => e.tokens));
    applyReported();
    if (snap.remainingRequests === 0 || snap.remainingTokens === 0) snap.exhausted = true;
    return snap;
  }

  /** Every scope+subject the ledger knows anything about (for the Live view). */
  known(): Array<{ scope: QuotaScope; subject: string }> {
    const keys = new Set([...this.limits.keys(), ...this.usage.keys(), ...this.reported.keys(), ...this.used.keys()]);
    return [...keys].map((k) => ({ scope: k.slice(0, k.indexOf(":")) as QuotaScope, subject: k.slice(k.indexOf(":") + 1) }));
  }

  /** Requests in the last minute, for the rate limit (evidence of what was sent). */
  requestsLastMinute(scope: QuotaScope, subject: string, now: number): number {
    return (this.usage.get(QuotaLedger.key(scope, subject)) ?? []).filter((e) => now - e.at < MINUTE).reduce((a, e) => a + e.requests, 0);
  }
}

// ---------------------------------------------------------------------------------------------
// Where stated limits come from (nothing here invents a figure)
// ---------------------------------------------------------------------------------------------

/** The subject of the user's own token limits in the ledger (scope "account"): one allowance for all routed work. */
export const USER_LIMITS_SUBJECT = "router-user-limits";

/**
 * (b) The token limit the user set in Routing settings (maxTokensPerDay), as a ledger limit over a 24 h window.
 * Evidence "assumed": it is the user's own ceiling, not a provider figure. maxTokensPerTask is not a window and stays with
 * ModelRouter.spendLimitReached. Returns null when the user set no daily limit (then the ledger knows nothing: unknown stays unknown).
 */
export function limitFromUserSettings(limits: { maxTokensPerDay: number | null }): KnownLimit | null {
  if (limits.maxTokensPerDay === null || !(limits.maxTokensPerDay > 0)) return null;
  return { scope: "account", subject: USER_LIMITS_SUBJECT, maxTokens: limits.maxTokensPerDay, windowMinutes: 24 * 60, evidence: "assumed" };
}

/**
 * (c) The known time windows from the app registry (`quotaWindow`, e.g. Freebuff's hour), keyed by the app's CLI id (the id the router uses).
 * Evidence "app-reported" when the registry entry was verified against the app, else "assumed".
 */
export function limitsFromRegistry(apps: ReadonlyArray<{ id: string; cli?: string; verified?: string; quotaWindow?: { minutes: number } }>): KnownLimit[] {
  const out: KnownLimit[] = [];
  for (const a of apps) {
    if (a.cli === undefined || a.quotaWindow === undefined) continue;
    out.push({ scope: "application", subject: a.cli, windowMinutes: a.quotaWindow.minutes, evidence: a.verified !== undefined && a.verified !== "" ? "app-reported" : "assumed" });
  }
  return out;
}

/**
 * The ledger snapshots a candidate is checked against: its application, its provider and its model, in that order.
 * Shared by the live path (ModelRouter.fitOf, where the provider subject IS the app id) and TaskRunner (headless/analysis route, where
 * it is the provider id), so both read the ledger the same way.
 */
export function scopeSnapshots(ledger: QuotaLedger, who: { appId: string; providerId: string; modelKey: string }, now: number): QuotaSnapshot[] {
  return [ledger.snapshot("application", who.appId, now), ledger.snapshot("provider", who.providerId, now), ledger.snapshot("model", who.modelKey, now)];
}

