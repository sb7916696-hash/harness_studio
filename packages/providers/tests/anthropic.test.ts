import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicAdapter } from "../src/adapters/anthropic.js";
import type { HarnessModelRequest, ProviderAuthContext, ProviderEvent } from "../src/types.js";

const CTX: ProviderAuthContext = {
  getSecret: async (keyId) => (keyId === "provider:anthropic" ? "sk-test" : null),
};

const REQ: HarnessModelRequest = {
  model: "claude-sonnet-4-5",
  system: "be brief",
  messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "hello" }] }],
};

const SSE_FIXTURE = [
  ': keep-alive\n',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":20}}}\n\n',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_89","name":"get_weather"}}\n\n',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"Paris\\""}}\n\n',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"}"}}\n\n',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done."}}\n\n',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}\n\n',
  'data: {"type":"message_stop"}\n\n',
].join("");

const ENCODER = new TextEncoder();

function sseResponse(bodyText: string, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(ENCODER.encode(bodyText));
      controller.close();
    },
  });
  return new Response(stream, { status });
}

async function collect(iter: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("AnthropicAdapter.stream (fixture SSE)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps message events to our normalized events with correct tool id/name", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("sk-test");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      return sseResponse(SSE_FIXTURE);
    });
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new AnthropicAdapter();
    const events = await collect(adapter.stream(REQ, CTX, new AbortController().signal));

    const toolCalls = events.filter((e): e is Extract<ProviderEvent, { type: "tool-call" }> => e.type === "tool-call");
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]?.id).toBe("toolu_89");
    expect(toolCalls[0]?.name).toBe("get_weather");
    expect(toolCalls.map((c) => c.argsDelta).join("")).toBe('{"city":"Paris"}');

    expect(events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", inputTokens: 20, outputTokens: 0 },
      { type: "usage", inputTokens: 0, outputTokens: 30 },
    ]);

    expect(events.filter((e) => e.type === "text-delta")).toEqual([{ type: "text-delta", text: "Done." }]);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "tool_use" });
  });

  it("non-2xx HTTP maps to an auth error event without a finish", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new AnthropicAdapter();
    const events = await collect(adapter.stream(REQ, CTX, new AbortController().signal));

    expect(events).toHaveLength(1);
    const err = events[0] as Extract<ProviderEvent, { type: "error" }>;
    expect(err.error.kind).toBe("auth");
    expect(err.error.detail).toContain("bad key");
    expect(events.some((e) => e.type === "finish")).toBe(false);
  });

  it("missing key short-circuits with an auth error and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new AnthropicAdapter();
    const events = await collect(
      adapter.stream(REQ, { getSecret: async () => null }, new AbortController().signal),
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    const err = events[0] as Extract<ProviderEvent, { type: "error" }>;
    expect(err.error.kind).toBe("auth");
  });
});
