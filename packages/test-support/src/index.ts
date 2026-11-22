/**
 * Test-only stand-in for a model provider: replays a script as provider events, with
 * no network. It lives here so the app itself can never reach it.
 */
import { createDefaultRegistry } from "@harness-studio/providers";
import type {
  HarnessModelRequest,
  ModelInfo,
  ProviderAdapter,
  ProviderAuthContext,
  ProviderEvent,
  ProviderId,
  ProviderRegistry,
} from "@harness-studio/providers";

export type MockStep =
  | { type: "thinking"; chunks: string[]; signature?: string }
  | { type: "text"; chunks: string[] }
  | { type: "tool"; name: string; input: unknown; argChunks?: string[] }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  | { type: "finish"; reason: "stop" | "tool_use" | "length" }
  | { type: "error"; detail: string; kind?: "auth" | "rate_limit" | "overloaded" | "invalid_request" }
  | { type: "abandon" }; // simulate pipeline abort mid-stream

export interface MockAdapterOptions {
  id?: string;
  displayName?: string;
  /** scripts consumed in FIFO order; the last one repeats for extra requests */
  scripts?: MockStep[][];
  /** artificial inter-event delay (ms) — keep 0 in tests */
  delayMs?: number;
}

export class MockProvider implements ProviderAdapter {
  readonly id = "mock" as unknown as ProviderId;
  readonly displayName: string;
  readonly capabilities = { vision: true, thinking: true, tools: true, batch: false };

  readonly requests: HarnessModelRequest[] = [];
  private scriptQueue: MockStep[][];
  private toolSeq = 0;

  constructor(opts: MockAdapterOptions = {}) {
    this.displayName = opts.displayName ?? "Mock (scripted)";
    this.scriptQueue = opts.scripts ?? [];
    this.delayMs = opts.delayMs ?? 0;
  }

  private delayMs: number;

  /** test seam: queue an additional script at runtime */
  pushScript(steps: MockStep[]): void {
    this.scriptQueue.push(steps);
  }

  private nextScript(): MockStep[] {
    if (this.scriptQueue.length === 0) {
      return [{ type: "text", chunks: ["(mock: no script queued)"] }, { type: "finish", reason: "stop" }];
    }
    const [head, ...rest] = this.scriptQueue;
    this.scriptQueue = head && rest.length > 0 ? rest : this.scriptQueue; // last repeats
    return head ?? [];
  }

  async listModels(): Promise<ModelInfo[]> {
    return [
      {
        provider: this.id,
        id: "mock-scripted",
        contextWindow: 100000,
        maxOutputTokens: 4096,
        supportsVision: true,
        supportsTools: true,
        supportsThinking: true,
        source: "catalog",
      },
    ];
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 0 };
  }

  async *stream(
    req: HarnessModelRequest,
    _ctx: ProviderAuthContext,
    signal: AbortSignal,
  ): AsyncGenerator<ProviderEvent, void, unknown> {
    this.requests.push({
      ...req,
      messages: req.messages.map((m) => ({
        ...m,
        blocks: m.blocks.map((b) => ({ ...b })),
      })),
    });
    const script = this.nextScript();

    for (const step of script) {
      if (signal.aborted) {
        yield { type: "finish", reason: "aborted" };
        return;
      }
      switch (step.type) {
        case "thinking":
          for (const c of step.chunks) {
            await this.tick();
            yield { type: "thinking-delta", text: c, ...(step.signature ? { signature: step.signature } : {}) };
          }
          break;
        case "text":
          for (const c of step.chunks) {
            await this.tick();
            yield { type: "text-delta", text: c };
          }
          break;
        case "tool": {
          const argChunks = step.argChunks ?? [JSON.stringify(step.input ?? {})];
          const id = `mock_${step.name}_${++this.toolSeq}`;
          for (const c of argChunks) {
            await this.tick();
            yield { type: "tool-call", id, name: step.name, argsDelta: c };
          }
          break;
        }
        case "usage":
          yield { type: "usage", inputTokens: step.inputTokens, outputTokens: step.outputTokens };
          break;
        case "finish":
          yield { type: "finish", reason: step.reason };
          return;
        case "error":
          yield { type: "error", error: { kind: step.kind ?? "invalid_request", detail: step.detail } };
          return;
        case "abandon":
          // stop emitting as if the transport died; the loop treats missing
          // finish as abort when the signal aborts concurrently
          return;
      }
    }
    yield { type: "finish", reason: "stop" };
  }

  private async tick(): Promise<void> {
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
  }
}

/** The app's providers, plus the stand-in under the id "mock". */
export function testRegistry(): ProviderRegistry {
  const registry = createDefaultRegistry();
  registry.register(new MockProvider());
  return registry;
}
