/**
 * Request security (spec 15 §S7 / spec 14): DNS-rebinding and CSRF defense for
 * a loopback-first server, plus optional bearer-token mode when the operator
 * binds a non-loopback address.
 *
 * Rules:
 * - `Host` must be loopback whenever the socket is loopback-bound.
 * - `Origin`, when present, must be loopback or explicitly allowlisted. With a token
 *   (strict mode) it must be exactly the server's own origin (the request's Host) or
 *   an allowlisted one, never just any loopback port; `Sec-Fetch-Site: cross-site|
 *   same-site` without an Origin is refused.
 * - When a token is configured (`start.ts` always sets one), every route except
 *   `/api/health` and the static UI requires `Authorization: Bearer <token>` or the
 *   UI's `thevel_session` cookie (compared in constant time).
 * - `OPTIONS` preflights are exempt from the token check (they carry no body).
 * - Repeated token failures from one address are rate-limited.
 */
import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ApiError, forbidden, unauthorized } from "../errors.js";
import { SESSION_COOKIE, cookieValue } from "./api-token.js";

export interface AuthConfig {
  /** Bearer token; required whenever the server binds a non-loopback host. */
  token?: string;
  /** Extra allowed origins, e.g. a Vite dev server on another port. */
  allowedOrigins?: string[];
  /** True when the socket is bound to 127.0.0.1 / ::1. */
  loopbackOnly?: boolean;
  /** Max failed token attempts per address inside the window. */
  maxFailures?: number;
  /** Failure window in ms. */
  windowMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Only the server's own origin (the request's `Host`) and `allowedOrigins` pass the
   * Origin check, instead of any loopback port. Defaults to on whenever a token is set.
   */
  strictOrigin?: boolean;
}

/** Fastify decorator name set on apps that run with a credential (see `isHardened`). */
export const HARDENED_DECORATOR = "hardenedApi";

/** True when the app was built with an API token: the credential, strict origin and confirm rules apply. */
export function isHardened(app: { hasDecorator(name: string): boolean }): boolean {
  return app.hasDecorator(HARDENED_DECORATOR);
}

/** What a caller must send in `X-Harness-Confirm` to approve a dangerous setting change. */
export function confirmFingerprint(kind: string, subject: string): string {
  return crypto.createHash("sha256").update(kind + "\n" + subject, "utf8").digest("hex").slice(0, 16);
}

/**
 * Dangerous settings (sending keys or the gateway token to another host) need a second,
 * explicit confirmation on top of the credential. The UI shows a dialog on the
 * `auth.confirm_required` answer and repeats the call with the header. Not enforced on a
 * token-less (in-process) app.
 */
export function assertConfirmed(
  app: { hasDecorator(name: string): boolean },
  request: FastifyRequest,
  kind: string,
  subject: string,
  message: string,
): void {
  if (!isHardened(app)) return;
  const fingerprint = confirmFingerprint(kind, subject);
  const given = request.headers["x-harness-confirm"];
  if (typeof given === "string" && constantTimeEqual(given, fingerprint)) return;
  throw new ApiError(403, "auth.confirm_required", message, { fingerprint });
}

// Wildcard binds (0.0.0.0 / ::) are deliberately excluded: they expose the
// socket on every interface and therefore must go through token auth.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True when the bind host (or a Host header) addresses this machine only. */
export function isLoopbackAddress(host: string | undefined): boolean {
  if (host === undefined || host.length === 0) return true;
  return LOOPBACK_HOSTS.has(hostnameOf(host)) || LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function hostnameOf(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.lastIndexOf(":");
  return colon > 0 && /^\d+$/.test(trimmed.slice(colon + 1)) ? trimmed.slice(0, colon) : trimmed;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return true; // HTTP/1.1 always sends Host; tolerate tests.
  return LOOPBACK_HOSTS.has(hostnameOf(hostHeader));
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

/** True when `origin` is exactly the address this request was sent to (scheme http, same host and port). */
function sameOriginAsHost(origin: string, hostHeader: string | undefined): boolean {
  if (hostHeader === undefined || hostHeader === "") return false;
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && url.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch {
    return false;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  // Hash first: timingSafeEqual requires equal lengths.
  const a = crypto.createHash("sha256").update(left, "utf8").digest();
  const b = crypto.createHash("sha256").update(right, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && left.length === right.length;
}

interface FailureRecord {
  count: number;
  resetAt: number;
}

export class AuthGuard {
  private readonly token: string | undefined;
  private readonly allowedOrigins: Set<string>;
  private readonly loopbackOnly: boolean;
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly strictOrigin: boolean;
  private readonly failures = new Map<string, FailureRecord>();

  constructor(config: AuthConfig = {}) {
    this.token = config.token;
    this.strictOrigin = config.strictOrigin ?? config.token !== undefined;
    this.allowedOrigins = new Set(config.allowedOrigins ?? []);
    this.loopbackOnly = config.loopbackOnly ?? true;
    this.maxFailures = config.maxFailures ?? 10;
    this.windowMs = config.windowMs ?? 60_000;
    this.now = config.now ?? Date.now;
    if (this.token === undefined && !this.loopbackOnly) {
      throw new Error("Refusing to bind non-loopback without an auth token");
    }
  }

  /** Fastify `onRequest` hook. Throws `ApiError`s; the error handler renders them. */
  readonly hook = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const host = request.headers.host;
    const origin = request.headers.origin;

    if (this.loopbackOnly && !isLoopbackHost(host)) {
      throw forbidden(`Host ${host ?? "(none)"} is not a loopback address`);
    }
    if (origin !== undefined) {
      const allowed = this.strictOrigin
        ? this.allowedOrigins.has(origin) || sameOriginAsHost(origin, host)
        : isLoopbackOrigin(origin) || this.allowedOrigins.has(origin);
      if (!allowed) throw forbidden(`Origin ${origin} is not allowed`);
    }

    if (this.token === undefined) return;
    // The built UI (index.html, assets) is public on loopback: it carries no data, and
    // serving it is how the browser receives its session cookie (a link from another
    // app is a legitimate cross-site navigation). Every other route, including a 404,
    // needs the credential. `routeOptions` is absent on test doubles.
    if (request.routeOptions?.url === "/*") return;
    // Fetch metadata: a request another site or another port of this machine made
    // without an Origin (a plain GET, an <img>) never reaches the API.
    if (this.strictOrigin && origin === undefined) {
      const site = request.headers["sec-fetch-site"];
      if (site === "cross-site" || site === "same-site") {
        throw forbidden(`Cross-site request refused (Sec-Fetch-Site: ${site})`);
      }
    }
    if (request.method === "OPTIONS") return;
    if (request.url === "/api/health" || request.url.startsWith("/api/health?")) return;
    // A service redirects the browser here, which can't carry the token. The one-time
    // `state` value proves the sign-in was started from this app.
    if (request.url.startsWith("/api/mcp/oauth/callback?")) return;
    // The UI's session cookie. A stale cookie (after a restart) is not a guess, so it
    // does not count toward the lockout.
    const cookie = cookieValue(request.headers.cookie, SESSION_COOKIE);
    if (cookie !== undefined && constantTimeEqual(cookie, this.token)) return;

    const ip = request.ip ?? "unknown";
    this.assertNotLocked(ip);

    const header = request.headers.authorization;
    const provided = header !== undefined && header.startsWith("Bearer ") ? header.slice(7) : null;
    if (provided === null) {
      throw unauthorized("Missing bearer token");
    }
    if (!constantTimeEqual(provided, this.token)) {
      this.recordFailure(ip);
      throw unauthorized("Invalid bearer token");
    }
    this.failures.delete(ip);
  };

  private assertNotLocked(ip: string): void {
    const record = this.failures.get(ip);
    if (record === undefined) return;
    if (record.resetAt <= this.now()) {
      this.failures.delete(ip);
      return;
    }
    if (record.count >= this.maxFailures) {
      const retryAfterMs = record.resetAt - this.now();
      throw unauthorized(`Too many failed authentication attempts; retry in ${Math.ceil(retryAfterMs / 1000)}s`);
    }
  }

  private recordFailure(ip: string): void {
    const now = this.now();
    const record = this.failures.get(ip);
    if (record === undefined || record.resetAt <= now) {
      this.failures.set(ip, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    record.count += 1;
  }
}

/** Convenience factory kept for call sites that only need the hook. */
export function createAuthHook(config: AuthConfig = {}): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return new AuthGuard(config).hook;
}
