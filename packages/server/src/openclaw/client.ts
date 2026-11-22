/**
 * OpenClawClient: the harness's HTTP client for one OpenClaw Gateway (loopback, shared-secret token).
 *
 * - The token is read through `getToken` at call time (the vault), sent only as `Authorization: Bearer`,
 *   and scrubbed from every message this module produces. It is never logged or put in a URL.
 * - Non-loopback hosts are refused unless the user allowed them (config.ts).
 * - Every call has a deadline and honours the caller's AbortSignal.
 * - Retries only where safe: GET calls (models) retry once after a connection failure. POST calls (tool invoke,
 *   chat) are never retried: a tool call may have side effects and a chat turn costs tokens.
 */
import { checkBaseUrl } from "./config.js";

export type OpenClawErrorKind = "config" | "auth" | "not_allowed" | "timeout" | "cancelled" | "network" | "http" | "protocol";

export class OpenClawError extends Error {
  constructor(readonly kind: OpenClawErrorKind, message: string, readonly status?: number) {
    super(message);
    this.name = "OpenClawError";
  }
}

export interface OpenClawClientOptions {
  baseUrl: string;
  /** The shared secret, from the vault. Null: no token (a Gateway in `mode: none` needs none). */
  getToken: () => Promise<string | null>;
  allowRemote?: boolean;
  /** The Gateway agent whose tool policy applies to /tools/invoke (`agentId`). Unset: not sent. */
  agentId?: string;
  /** Default deadline per call (ms). */
  timeoutMs?: number;
  /** Tests only. */
  fetchImpl?: typeof fetch;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ChatRequest {
  /** An agent target: `openclaw/default`, `openclaw/<agentId>`. */
  model: string;
  messages: Array<Record<string, unknown>>;
  tools?: unknown[];
  /** The backend model for this call (`x-openclaw-model`). */
  backendModel?: string;
  /** Set only to continue one Gateway session; unset = stateless (default). */
  sessionKey?: string;
  body?: Record<string, unknown>;
}

export class OpenClawClient {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: OpenClawClientOptions) {
    this.fetchFn = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private base(): string {
    const check = checkBaseUrl(this.opts.baseUrl, this.opts.allowRemote === true);
    if (!check.ok) throw new OpenClawError("config", check.reason);
    return this.opts.baseUrl.replace(/\/+$/, "");
  }

  /** Headers with the token. Callers must never log what this returns. */
  private async headers(extra: Record<string, string> = {}): Promise<{ headers: Record<string, string>; token: string | null }> {
    const token = await this.opts.getToken();
    return { headers: { ...(token !== null && token !== "" ? { authorization: "Bearer " + token } : {}), ...extra }, token };
  }

  private scrub(text: string, token: string | null): string {
    let out = text;
    if (token !== null && token.length >= 4) out = out.split(token).join("[token]");
    return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [token]").slice(0, 400);
  }

  /** One request with a deadline; maps failures to OpenClawError (no token in any message). */
  private async send(path: string, init: { method: "GET" | "POST"; body?: unknown; extraHeaders?: Record<string, string>; accept?: string; auth?: boolean }, call: CallOptions): Promise<Response> {
    const url = this.base() + path;
    const { headers, token } = init.auth === false ? { headers: {} as Record<string, string>, token: null } : await this.headers(init.extraHeaders);
    const timeout = AbortSignal.timeout(call.timeoutMs ?? this.timeoutMs);
    const signal = call.signal !== undefined ? AbortSignal.any([timeout, call.signal]) : timeout;
    try {
      return await this.fetchFn(url, {
        method: init.method,
        headers: { ...headers, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(init.accept !== undefined ? { accept: init.accept } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal,
        redirect: "error",
      });
    } catch (err) {
      if (call.signal?.aborted === true) throw new OpenClawError("cancelled", "The OpenClaw call was cancelled.");
      if (timeout.aborted) throw new OpenClawError("timeout", "OpenClaw did not answer in time.");
      throw new OpenClawError("network", "Could not reach OpenClaw: " + this.scrub(String((err as Error).message ?? err), token));
    }
  }

  private async httpError(res: Response): Promise<OpenClawError> {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 300);
    } catch { /* no body */ }
    const token = await this.opts.getToken().catch(() => null);
    const clean = this.scrub(detail, token);
    if (res.status === 401 || res.status === 403) return new OpenClawError("auth", "OpenClaw refused the token (HTTP " + res.status + ")." + (clean !== "" ? " " + clean : ""), res.status);
    if (res.status === 404) return new OpenClawError("not_allowed", "OpenClaw has no such endpoint or tool, or its tool policy does not allow it (HTTP 404).", 404);
    return new OpenClawError("http", "OpenClaw answered HTTP " + res.status + (clean !== "" ? ": " + clean : ""), res.status);
  }

  private async getJson(path: string, call: CallOptions): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.send(path, { method: "GET", accept: "application/json" }, call);
        if (!res.ok) throw await this.httpError(res);
        try {
          return await res.json();
        } catch {
          throw new OpenClawError("protocol", "OpenClaw answered with something that is not JSON.");
        }
      } catch (err) {
        // A GET is safe to repeat once, only after a connection failure.
        if (err instanceof OpenClawError && err.kind === "network" && attempt === 0) continue;
        throw err;
      }
    }
  }

  /** The Gateway's unauthenticated liveness check (no token is sent). Never throws. */
  async health(call: CallOptions = {}): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
      const res = await this.send("/healthz", { method: "GET", auth: false }, call);
      await res.arrayBuffer().catch(() => undefined);
      return res.ok ? { ok: true, latencyMs: Date.now() - started } : { ok: false, latencyMs: Date.now() - started, error: "HTTP " + res.status };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: (err as Error).message };
    }
  }

  /** GET /v1/models: the agent targets (`openclaw`, `openclaw/default`, `openclaw/<agentId>`). */
  async models(call: CallOptions = {}): Promise<Array<{ id: string }>> {
    const body = await this.getJson("/v1/models", call);
    const data = typeof body === "object" && body !== null ? (body as { data?: unknown }).data : undefined;
    if (!Array.isArray(data)) throw new OpenClawError("protocol", "OpenClaw's model list has no `data` array.");
    return data.flatMap((row) => (typeof row === "object" && row !== null && typeof (row as { id?: unknown }).id === "string" ? [{ id: (row as { id: string }).id }] : []));
  }

  /**
   * POST /tools/invoke. Returns the `result` of `{ ok: true, result }`.
   * 404 means the tool is not allowed by the Gateway's tool policy (or does not exist): kind "not_allowed".
   */
  async invokeTool(tool: string, args: unknown, call: CallOptions & { sessionKey?: string } = {}): Promise<unknown> {
    const res = await this.send("/tools/invoke", { method: "POST", body: { tool, ...(this.opts.agentId !== undefined && this.opts.agentId !== "" ? { agentId: this.opts.agentId } : {}), args, ...(call.sessionKey !== undefined ? { sessionKey: call.sessionKey } : {}) }, accept: "application/json" }, call);
    if (!res.ok) {
      const err = await this.httpError(res);
      if (err.kind === "not_allowed") throw new OpenClawError("not_allowed", "The Gateway does not allow the tool \"" + tool + "\" (HTTP 404). Allow it in the Gateway's tool policy.", 404);
      throw err;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new OpenClawError("protocol", "OpenClaw's tool answer is not JSON.");
    }
    if (typeof body !== "object" || body === null || (body as { ok?: unknown }).ok !== true) {
      throw new OpenClawError("protocol", "OpenClaw's tool answer is not { ok: true, result }.");
    }
    return (body as { result?: unknown }).result;
  }

  /** The optional per-call headers of a chat request (no token). Shared by this client and the provider adapter. */
  static chatHeaders(req: Pick<ChatRequest, "backendModel" | "sessionKey">): Record<string, string> {
    return {
      ...(req.backendModel !== undefined && req.backendModel !== "" ? { "x-openclaw-model": req.backendModel } : {}),
      ...(req.sessionKey !== undefined && req.sessionKey !== "" ? { "x-openclaw-session-key": req.sessionKey } : {}),
    };
  }

  /** POST /v1/chat/completions, not streamed: the parsed JSON. (The harness's tool loop streams through the provider adapter.) */
  async chat(req: ChatRequest, call: CallOptions = {}): Promise<unknown> {
    const res = await this.send("/v1/chat/completions", {
      method: "POST",
      body: { model: req.model, messages: req.messages, ...(req.tools !== undefined && req.tools.length > 0 ? { tools: req.tools, tool_choice: "auto" } : {}), stream: false, ...(req.body ?? {}) },
      extraHeaders: OpenClawClient.chatHeaders(req),
      accept: "application/json",
    }, { ...call, timeoutMs: call.timeoutMs ?? 120_000 });
    if (!res.ok) throw await this.httpError(res);
    try {
      return await res.json();
    } catch {
      throw new OpenClawError("protocol", "OpenClaw's chat answer is not JSON.");
    }
  }
}
