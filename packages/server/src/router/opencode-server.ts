/**
 * OpenCode reached through its own local server (`opencode serve`), ladder step "LOCAL-HTTP".
 *
 * Why the server and not `opencode run`: each request can switch every OpenCode tool off (so the
 * agent is only a brain and cannot touch the project), take Harness-Studio's system prompt, and comes back
 * with structured facts: the model that really answered (`info.modelID` / `providerID`), token
 * counts (`info.tokens`), and a structured error (`info.error`: APIError with statusCode and
 * response headers, ProviderAuthError…).
 *
 * Seen on this machine (2026-11-08): when OpenCode Zen's free allowance is used up, the provider
 * answers "Free usage limit reached" within seconds, but `POST /session/:id/message` keeps the
 * request open while OpenCode retries. So the prompt is sent with `prompt_async` and the session is
 * polled: the error is read as soon as OpenCode records it, instead of a five-minute silent wait.
 *
 * Only OpenCode's own `opencode` provider (Zen) is used here. OpenCode also serves google,
 * openrouter and groq, but those run on the user's API keys, which the router does not use.
 *
 * Transport note: requests to this local server are plain JSON over loopback; Node's fetch already
 * asks for gzip. Gzip saves bytes on the wire, never tokens: the model is billed for the text.
 */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { agentEnv, agentFile, CLI_AGENTS, unwrapShim } from "../agents.js";
import { cmdJoin } from "../connectors/cmd-args.js";
import { parseReply, parseStructured, REPLY_SCHEMA, textModePrompt } from "./cli-text.js";
import { createRunSandbox, type RunSandbox } from "./run-sandbox.js";

export interface OpenCodeReply {
  modelId: string | null;
  providerId: string | null;
  text: string;
  structured: unknown;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number } | null;
  error: { name: string; message: string; statusCode?: number; retryAfterMs?: number } | null;
  messageId: string | null;
}

/** "google/gemma-4-31b-it" → provider google, model gemma-4-31b-it; a bare id is OpenCode's own (Zen). */
export function providerAndModel(modelId: string): { providerID: string; modelID: string } {
  const at = modelId.indexOf("/");
  return at > 0 ? { providerID: modelId.slice(0, at), modelID: modelId.slice(at + 1) } : { providerID: "opencode", modelID: modelId };
}

const providerAndModelNames = (id: string): { modelId: string; providerId: string } => ({ modelId: providerAndModel(id).modelID, providerId: providerAndModel(id).providerID });

/** The one OpenCode server Harness-Studio runs, started on first use. */
class OpenCodeServer {
  private base: Promise<string> | null = null;
  private child: ChildProcess | null = null;
  /** The server's own harness-owned directory: its config file and TEMP, removed when it stops. */
  private sandbox: RunSandbox | null = null;

  url(): Promise<string> {
    this.base ??= this.start().catch((e: unknown) => {
      this.base = null;
      throw e;
    });
    return this.base;
  }

  private async start(): Promise<string> {
    const def = CLI_AGENTS.find((d) => d.id === "opencode");
    if (def === undefined) throw new Error("OpenCode is not known");
    const file = await agentFile(def);
    if (file === null) throw new Error("OpenCode isn't installed");
    const unwrapped = unwrapShim(file);
    const command = unwrapped?.command ?? file;
    // Port 0: the OS picks a free one; OpenCode prints the address it listens on.
    const args = [...(unwrapped?.prefix ?? []), "serve", "--port", "0", "--hostname", "127.0.0.1"];
    this.sandbox?.dispose();
    this.sandbox = createRunSandbox({ taskId: "server", agentId: "opencode" });
    const sandbox = this.sandbox;
    const isCmd = unwrapped === null && /\.(cmd|bat)$/i.test(file);
    const child = isCmd
      ? spawn(cmdJoin(command, args), { env: openCodeServerEnv(sandbox), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], shell: process.env.ComSpec ?? "cmd.exe" })
      : spawn(command, args, { env: openCodeServerEnv(sandbox), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    child.on("exit", () => {
      this.child = null;
      this.base = null;
      sandbox.dispose();
    });
    return await new Promise<string>((resolve, reject) => {
      let seen = "";
      const timer = setTimeout(() => reject(new Error("OpenCode's server did not start within 60 s: " + seen.slice(-200))), 60_000);
      const onData = (d: Buffer) => {
        seen += d.toString();
        const m = /listening on (http:\/\/[\d.]+:\d+)/.exec(seen);
        if (m !== null) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
    this.base = null;
    this.sandbox?.dispose();
    this.sandbox = null;
  }
}

/**
 * The environment OpenCode's server starts with: the user's own (its login), their MCP servers
 * switched off for this run, and the sandbox's config file (OPENCODE_CONFIG: nothing shared, no
 * auto-update). OpenCode's config and sessions are never written by Harness-Studio.
 */
export function openCodeServerEnv(sandbox: RunSandbox): NodeJS.ProcessEnv {
  return { ...agentEnv("opencode"), ...sandbox.env() };
}

export const openCodeServer = new OpenCodeServer();

/** Whether OpenCode's server answers its health check: the handshake, not proof of quota. */
export async function openCodeHandshake(): Promise<{ ok: boolean; version: string | null; error?: string }> {
  try {
    const base = await openCodeServer.url();
    const body = await json<{ healthy?: boolean; version?: string }>(base + "/global/health");
    return { ok: body.healthy === true, version: body.version ?? null };
  } catch (e) {
    return { ok: false, version: null, error: (e as Error).message };
  }
}

/**
 * One request to OpenCode's server over plain `node:http`, a fresh connection each time. Node's
 * fetch reuses connections, and OpenCode's server closes them between polls: every poll then
 * failed with ECONNRESET (2026-11-08) while `curl` read the same results fine.
 */
export function json<T>(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; ms?: number } = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    // A whole-request limit, not only the socket's idle one: a server that trickles bytes (or accepts and never
    // finishes, as one did against a local inline provider, D-3) never trips an idle timeout.
    const limit = init.ms ?? 30_000;
    const whole = setTimeout(() => req.destroy(new Error("OpenCode server: no complete reply in " + Math.round(limit / 1000) + " s")), limit);
    const done = <V>(f: (v: V) => void) => (v: V) => {
      clearTimeout(whole);
      f(v);
    };
    resolve = done(resolve);
    reject = done(reject);
    const req = http.request(url, { method: init.method ?? "GET", headers: { ...init.headers, ...(init.body !== undefined ? { "content-length": Buffer.byteLength(init.body) } : {}) }, agent: false, timeout: limit }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const status = res.statusCode ?? 0;
        if (status >= 400) return reject(new Error("OpenCode server: HTTP " + status + " " + text.slice(0, 200)));
        try {
          resolve((status === 204 || text === "" ? undefined : JSON.parse(text)) as T);
        } catch (e) {
          reject(e as Error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("OpenCode server: no reply in " + Math.round(limit / 1000) + " s")));
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/**
 * One prompt to OpenCode as a brain: its tools off, Harness-Studio's system prompt, sent async and read
 * back from the session (result or structured error). The session is deleted afterwards so the
 * user's OpenCode history isn't filled with Harness-Studio's calls.
 */
export async function askOpenCode(opts: { taskId?: string; modelId: string; system: string; text: string; directory: string; structured: boolean; signal: AbortSignal; timeoutMs?: number; onProgress?: (chars: number) => void; /** Tests: a stand-in server's address, and shorter waits. */ base?: string; pollMs?: number; idleMs?: number }): Promise<OpenCodeReply> {
  const base = opts.base ?? (await openCodeServer.url());
  const q = "?directory=" + encodeURIComponent(opts.directory);
  const ids = await json<string[]>(base + "/experimental/tool/ids" + q);
  const tools = Object.fromEntries(ids.map((t) => [t, false]));
  // A NEW session for this call only (never the user's): its id goes in the call's record, and the
  // title carries the sandbox id so a leftover one is recognisable.
  const sandbox = createRunSandbox({ taskId: opts.taskId ?? crypto.randomUUID(), agentId: "opencode" });
  const ses = await json<{ id: string }>(base + "/session" + q, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Harness-Studio call " + sandbox.id }) }).catch((e: unknown) => {
    sandbox.dispose();
    throw e;
  });
  sandbox.record({ sessionId: ses.id, directory: opts.directory, modelId: opts.modelId });
  const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
  try {
    await json(base + "/session/" + ses.id + "/prompt_async" + q, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: providerAndModel(opts.modelId),
        tools,
        system: opts.system,
        ...(opts.structured ? { format: { type: "json_schema", schema: REPLY_SCHEMA } } : {}),
        parts: [{ type: "text", text: opts.text }],
      }),
    });
    // Since when the session has been idle with no answer begun (null: it is working, or nothing is known).
    let idleSince: number | null = null;
    while (Date.now() < deadline && !opts.signal.aborted) {
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 1_500));
      let msgs: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>;
      try {
        msgs = await json(base + "/session/" + ses.id + "/message" + q, { ms: Math.max(2_000, Math.min(30_000, deadline - Date.now())) });
      } catch {
        continue; // a dropped poll (seen here: ECONNRESET) is not the model's failure
      }
      // OpenCode retries a failing provider call forever without marking the message failed; its
      // session status says so, with the provider's own message ("Free usage limit reached…").
      try {
        const status = await json<Record<string, { type: string; attempt?: number; message?: string }>>(base + "/session/status" + q, { ms: Math.max(2_000, Math.min(30_000, deadline - Date.now())) });
        const s = status[ses.id];
        const message = s?.message ?? "";
        if (s?.type === "retry" && (/limit reached|quota|insufficient|credits|subscribe/i.test(message) || (s.attempt ?? 0) >= 3)) {
          return { modelId: providerAndModel(opts.modelId).modelID, providerId: providerAndModel(opts.modelId).providerID, text: "", structured: null, tokens: null, error: { name: "APIError", message: message || "OpenCode kept retrying the provider" }, messageId: null };
        }
        // A busy or retrying session is listed here; an idle one is not.
        idleSince = s === undefined || s.type === "idle" ? (idleSince ?? Date.now()) : null;
      } catch { /* status is a shortcut; the messages below still tell */ }
      const last = msgs.filter((m) => m.info.role === "assistant").at(-1);
      if (last === undefined) {
        // It took the prompt and then did nothing (a provider it cannot start, seen live: no assistant message, not busy): not waited out.
        const limit = opts.idleMs ?? 45_000;
        if (idleSince !== null && Date.now() - idleSince >= limit) {
          return { ...providerAndModelNames(opts.modelId), text: "", structured: null, tokens: null, error: { name: "NoStart", message: "OpenCode accepted the prompt for " + opts.modelId + " but started no answer within " + Math.round(limit / 1000) + " s" }, messageId: null };
        }
        continue;
      }
      opts.onProgress?.(last.parts.reduce((n, p) => n + (typeof p.text === "string" ? p.text.length : 0), 0));
      const info = last.info as { id?: string; modelID?: string; providerID?: string; error?: { name: string; data?: { message?: string; statusCode?: number; responseHeaders?: Record<string, string> } }; tokens?: { input: number; output: number; reasoning: number; cache: { read: number } }; time?: { completed?: number }; structured?: unknown };
      if (info.error === undefined && info.time?.completed === undefined) continue;
      const retryAfter = info.error?.data?.responseHeaders?.["retry-after"];
      return {
        modelId: info.modelID ?? null,
        providerId: info.providerID ?? null,
        text: last.parts.filter((p) => p.type === "text").map((p) => String(p.text ?? "")).join(""),
        structured: info.structured ?? null,
        tokens: info.tokens !== undefined ? { input: info.tokens.input, output: info.tokens.output, reasoning: info.tokens.reasoning, cacheRead: info.tokens.cache.read } : null,
        error: info.error !== undefined ? { name: info.error.name, message: info.error.data?.message ?? info.error.name, ...(info.error.data?.statusCode !== undefined ? { statusCode: info.error.data.statusCode } : {}), ...(retryAfter !== undefined && Number.isFinite(Number(retryAfter)) ? { retryAfterMs: Number(retryAfter) * 1000 } : {}) } : null,
        messageId: info.id ?? null,
      };
    }
    return { modelId: null, providerId: null, text: "", structured: null, tokens: null, error: { name: "Timeout", message: opts.signal.aborted ? "stopped" : "no answer within " + Math.round((opts.timeoutMs ?? 300_000) / 1000) + " s" }, messageId: null };
  } finally {
    // OpenCode keeps retrying a failed call; stop it, then remove Harness-Studio's session.
    await json(base + "/session/" + ses.id + "/abort" + q, { method: "POST", ms: 5_000 }).catch(() => undefined);
    await json(base + "/session/" + ses.id + q, { method: "DELETE", ms: 5_000 }).catch(() => undefined);
    sandbox.dispose();
  }
}

/** Error name → the kind Harness-Studio's availability check reads (with the status code it carries). */
function kindOf(name: string): string {
  if (name === "ProviderAuthError") return "auth";
  if (name === "Timeout") return "network";
  return "invalid_request";
}

/** One step of OpenCode as a model through its server, as provider events Harness-Studio's loop understands. */
export async function* openCodeServerStream(modelId: string, req: HarnessModelRequest, cwd: string, signal: AbortSignal, structured: boolean, ask: typeof askOpenCode = askOpenCode, progressEveryMs = 10_000): AsyncGenerator<ProviderEvent> {
  let chars = 0;
  let settled = false;
  const pending = ask({ modelId, system: req.system ?? "", text: textModePrompt({ ...req, system: "" }, structured), directory: cwd, structured, signal, onProgress: (n) => (chars = n) });
  const done = pending.then(() => undefined, () => undefined).then(() => void (settled = true));
  // A long answer says that it is arriving, only when more of it came: a hung call stays silent for the stall guard.
  let told = 0;
  while (!settled) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([done, new Promise<void>((r) => (timer = setTimeout(r, progressEveryMs)))]);
    clearTimeout(timer);
    if (!settled && chars > told) {
      told = chars;
      yield { type: "thinking-delta", text: "opencode: working, " + told + " characters of output so far\n" };
    }
  }
  const reply = await pending;
  if (signal.aborted) return;
  if (reply.modelId !== null) yield { type: "answered-by", appId: "opencode", modelId: (reply.providerId ?? "opencode") + "/" + reply.modelId, transport: "LOCAL-HTTP", modelSource: "reported" };
  if (reply.tokens !== null) yield { type: "usage", inputTokens: reply.tokens.input, outputTokens: reply.tokens.output, callId: "opencode-" + (reply.messageId ?? crypto.randomUUID()), source: "provider" };
  if (reply.error !== null) {
    yield { type: "error", error: { kind: kindOf(reply.error.name) as never, ...(reply.error.statusCode !== undefined ? { status: reply.error.statusCode } : {}), ...(reply.error.retryAfterMs !== undefined ? { retryAfterMs: reply.error.retryAfterMs } : {}), detail: reply.error.message } };
    return;
  }
  const parsed = (structured && reply.structured !== null ? parseStructured(JSON.stringify({ structured_output: reply.structured })) : null) ?? parseReply(reply.text);
  if (parsed.text === "" && parsed.calls.length === 0) {
    yield { type: "error", error: { kind: "network", detail: "OpenCode returned an empty answer" } };
    return;
  }
  if (parsed.text !== "") yield { type: "text-delta", text: parsed.text };
  for (const call of parsed.calls) yield { type: "tool-call", id: "oc_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
  yield { type: "finish", reason: parsed.calls.length > 0 ? "tool_use" : "stop" };
}
