/**
 * The Gateway as an OpenAI-compatible provider for the harness's OWN tool loop. The harness sends its tools as OpenAI
 * function tools, the Gateway's agent answers with `tool_calls`, the harness executes them through its permission
 * engine and workspace and posts `role:"tool"` results back, until `finish_reason: "stop"`.
 *
 * Reuses `streamOpenAIStyle` (messages with tool_call_id, streamed `delta.tool_calls`, usage, error mapping). Adds only
 * what the Gateway needs:
 *  - the `model` is an AGENT TARGET (`openclaw/default`, `openclaw/<agentId>`);
 *  - an optional backend model for the call, written `<target>#<provider/model>`, goes in `x-openclaw-model`;
 *  - `x-openclaw-session-key` is never set, so every call is stateless (the harness owns the conversation);
 *  - it is a provider only while "Use OpenClaw" and "use OpenClaw as a model provider" are on and a token is stored.
 */
import { streamOpenAIStyle, type HarnessModelRequest, type ModelInfo, type ProviderAdapter, type ProviderAuthContext, type ProviderEvent, type ProviderId } from "@harness-studio/providers";
import { OpenClawClient } from "./client.js";
import { OPENCLAW_PROVIDER_ID, checkBaseUrl } from "./config.js";
import type { OpenClawService } from "./service.js";

/** `openclaw/default#anthropic/claude-sonnet` -> target and backend. */
export function splitModelId(id: string): { target: string; backend?: string } {
  const i = id.indexOf("#");
  if (i < 0) return { target: id };
  const backend = id.slice(i + 1);
  return backend === "" ? { target: id.slice(0, i) } : { target: id.slice(0, i), backend };
}

export class OpenClawProviderAdapter implements ProviderAdapter {
  // The provider id is open (not one of PROVIDER_IDS): the registry only keys by it, like the router's own adapter.
  readonly id = OPENCLAW_PROVIDER_ID as unknown as ProviderId;
  readonly displayName = "OpenClaw Gateway";
  readonly capabilities = { vision: false, thinking: false, tools: true, batch: false };

  constructor(private readonly service: OpenClawService) {}

  async listModels(_ctx?: ProviderAuthContext): Promise<ModelInfo[]> {
    if (!this.service.providerActive()) return [];
    const cost = this.service.settings().providerCost === "free" ? { inputCostPerMTok: 0, outputCostPerMTok: 0 } : {};
    try {
      const rows = await this.service.client().models({ timeoutMs: 5_000 });
      return rows.map((m) => ({
        provider: "openai-compat" as const,
        id: m.id,
        displayName: "OpenClaw " + (m.id === "openclaw" ? "(default agent)" : m.id.replace(/^openclaw[/:]/, "agent ")),
        contextWindow: 128_000,
        maxOutputTokens: 0,
        supportsVision: false,
        supportsTools: true,
        supportsThinking: false,
        ...cost,
        source: "discovered" as const,
      }));
    } catch (err) {
      this.service.noteError(err);
      return [];
    }
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
      const client = this.service.client();
      const health = await client.health({ timeoutMs: 5_000 });
      if (!health.ok) return { ok: false, latencyMs: Date.now() - started, error: health.error ?? "unreachable" };
      await client.models({ timeoutMs: 5_000 });
      return { ok: true, latencyMs: Date.now() - started };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: (err as Error).message };
    }
  }

  async *stream(req: HarnessModelRequest, _ctx: ProviderAuthContext, signal: AbortSignal): AsyncGenerator<ProviderEvent, void, unknown> {
    if (!this.service.providerActive()) {
      yield { type: "error", error: { kind: "invalid_request", detail: "OpenClaw is not enabled as a model provider (Settings > OpenClaw)." } };
      return;
    }
    const s = this.service.settings();
    const check = checkBaseUrl(s.baseUrl, s.allowRemote);
    if (!check.ok) {
      yield { type: "error", error: { kind: "invalid_request", detail: check.reason } };
      return;
    }
    const token = await this.service.token();
    const { target, backend } = splitModelId(req.model);
    yield* streamOpenAIStyle(req, {
      endpoint: s.baseUrl.replace(/\/+$/, "") + "/v1/chat/completions",
      headers: {
        ...(token !== null && token !== "" ? { authorization: "Bearer " + token } : {}),
        ...OpenClawClient.chatHeaders({ ...(backend !== undefined ? { backendModel: backend } : {}) }),
      },
      model: target,
      signal,
    });
  }
}
