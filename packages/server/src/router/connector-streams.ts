/**
 * A CLI's local OpenAI-compatible server (found by the connector layer's probes: `<cli> serve --port N`) used as THE-VEL's model.
 * The connector runner (connectors/runner.ts, mechanism "http-api") starts the server on a free port, waits for it, identifies it as
 * OpenAI-compatible, posts the prompt as a chat completion and ends the server with its children. Nothing here names an app.
 *
 * The prompt is THE-VEL's usual text-mode prompt (commands as <tool_call> text); a chat completion has no tools of its own to reach, so
 * this way cannot edit files by itself.
 */
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { executeWay, realDeps, type ConnectorDeps, type PlannedWay, type ResolvedTarget } from "../connectors/index.js";
import { parseReply, parseStructured, textModePrompt, type Way } from "./cli-text.js";

export interface HttpStreamOptions {
  deps?: ConnectorDeps;
  /** Time box for the whole call. */
  timeoutMs?: number;
  /** Extra environment for the server process (an injected endpoint, a sandbox HOME). */
  env?: Record<string, string>;
}

/** One step through the server way, as provider events. */
export async function* connectorHttpStream(agentId: string, way: Way, req: HarnessModelRequest, cwd: string, signal: AbortSignal, opts: HttpStreamOptions = {}): AsyncGenerator<ProviderEvent> {
  const c = way.connector as { target: ResolvedTarget; planned: PlannedWay } | undefined;
  if (c === undefined) {
    yield { type: "error", error: { kind: "invalid_request", detail: "this local-server way has no connector plan to run" } };
    return;
  }
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deps = opts.deps ?? realDeps();
  const run = executeWay(c.target, c.planned, { prompt: textModePrompt(req), cwd, timeoutMs, ...(opts.env !== undefined ? { env: opts.env } : {}) }, deps);
  const aborted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  const r = await Promise.race([run, aborted]);
  if (r === null || signal.aborted) return;
  yield { type: "answered-by", appId: agentId, modelId: null, transport: "LOCAL-HTTP", modelSource: "requested" };
  if (r.outcome === "needs-login") {
    yield { type: "error", error: { kind: "auth", detail: "not signed in: " + r.detail } };
    return;
  }
  if (r.outcome === "needs-payment") {
    yield { type: "error", error: { kind: "payment_required", detail: "payment required: " + r.detail } };
    return;
  }
  if (r.outcome !== "ok") {
    yield { type: "error", error: { kind: "network", detail: (r.outcome + ": " + r.detail).slice(0, 300) } };
    return;
  }
  const { text, calls } = parseStructured(r.text) ?? parseReply(r.text);
  if (text === "" && calls.length === 0) {
    yield { type: "error", error: { kind: "network", detail: "empty answer from the local server" } };
    return;
  }
  if (text !== "") yield { type: "text-delta", text };
  for (const call of calls) yield { type: "tool-call", id: "http_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
  yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
}
