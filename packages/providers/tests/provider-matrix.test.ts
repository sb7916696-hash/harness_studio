/**
 * Each adapter against a stand-in for its provider's wire format: a streamed
 * reply, a tool call, and the follow-up request that carries the tool's result.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { AnthropicAdapter } from "../src/adapters/anthropic.js";
import { OllamaAdapter } from "../src/adapters/ollama.js";
import { OpenAIAdapter } from "../src/adapters/openai.js";
import { OpenAICompatAdapter } from "../src/adapters/openai-compat.js";
import { OpenRouterAdapter } from "../src/adapters/openrouter.js";
import { ZaiAdapter } from "../src/adapters/zai.js";
import { buildOpenAIMessages } from "../src/adapters/openai-style.js";
import type { ProviderAdapter, ProviderEvent, ToolSchema } from "../src/types.js";

const auth = { getSecret: async () => "test-key" };
const tool: ToolSchema = { name: "Ping", description: "d", parameters: { type: "object", properties: { note: { type: "string" } } } };
const ask: CanonicalMessage = { id: "u", role: "user", blocks: [{ kind: "text", text: "hi" }] };

afterEach(() => vi.unstubAllGlobals());

async function drain(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

function sse(chunks: unknown[]): Response {
  return new Response(chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n", { status: 200 });
}

function argsOf(events: ProviderEvent[]): string {
  return events.flatMap((e) => (e.type === "tool-call" ? [e.argsDelta] : [])).join("");
}

function textOf(events: ProviderEvent[]): string {
  return events.flatMap((e) => (e.type === "text-delta" ? [e.text] : [])).join("");
}

const OPENAI_STREAM = [
  { choices: [{ delta: { content: "Hel" } }] },
  { choices: [{ delta: { content: "lo" } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Ping", arguments: "{\"note\"" } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":\"x\"}" } }] }, finish_reason: "tool_calls" }] },
  { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } },
];

const OPENAI_FAMILY: Array<[string, () => ProviderAdapter, string]> = [
  ["openai", () => new OpenAIAdapter(), "https://api.openai.com/v1/chat/completions"],
  ["openrouter", () => new OpenRouterAdapter(), "https://openrouter.ai/api/v1/chat/completions"],
  ["zai", () => new ZaiAdapter(), "https://api.z.ai/api/coding/paas/v4/chat/completions"],
  [
    "a custom gateway",
    () => new OpenAICompatAdapter({ profile: { name: "gw", baseUrl: "https://gw.example/v1/", apiKeyRef: "provider:gw" } }),
    "https://gw.example/v1/chat/completions",
  ],
];

describe.each(OPENAI_FAMILY)("%s", (_name, make, endpoint) => {
  it("streams text and a split tool call, with the key in a header", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => sse(OPENAI_STREAM));
    vi.stubGlobal("fetch", fetchMock);
    const events = await drain(make().stream(
      { model: "m", messages: [ask], tools: [tool], maxTokens: 100 },
      auth,
      new AbortController().signal,
    ));
    expect(textOf(events)).toBe("Hello");
    expect(JSON.parse(argsOf(events))).toEqual({ note: "x" });
    expect(events.some((e) => e.type === "finish" && e.reason === "tool_use")).toBe(true);
    expect(events.some((e) => e.type === "usage" && e.inputTokens === 3)).toBe(true);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(endpoint);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    expect(endpoint).not.toContain("test-key");
    const body = JSON.parse(String(init.body)) as { tools: unknown[]; stream: boolean };
    expect(body.stream).toBe(true);
    expect(body.tools).toHaveLength(1);
  });

  it("surfaces a rejected key as an auth error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 })));
    const events = await drain(make().stream({ model: "m", messages: [ask] }, auth, new AbortController().signal));
    expect(events.some((e) => e.type === "error" && e.error.kind === "auth")).toBe(true);
  });
});

describe("tool rounds in the OpenAI format", () => {
  const round: CanonicalMessage[] = [
    ask,
    { id: "a", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "c1", toolName: "Ping", input: { note: "x" }, signature: "sig" }] },
    {
      id: "r",
      role: "user",
      blocks: [{
        kind: "tool_result",
        toolUseId: "c1",
        content: [{ kind: "text", text: "pong" }, { kind: "image", mediaType: "image/jpeg", data64: "QQ==" }],
      }],
    },
  ];

  it("replays Google's thought signature, which its endpoint requires", () => {
    const messages = buildOpenAIMessages({ model: "m", messages: round });
    const call = (messages[1] as { tool_calls: Array<Record<string, unknown>> }).tool_calls[0];
    expect(call?.extra_content).toEqual({ google: { thought_signature: "sig" } });
  });

  it("captures that signature from a stream", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "Ping", arguments: "{}" }, extra_content: { google: { thought_signature: "s1" } } }] }, finish_reason: "tool_calls" }] },
    ])));
    const events = await drain(new OpenAIAdapter().stream({ model: "m", messages: [ask] }, auth, new AbortController().signal));
    expect(events.some((e) => e.type === "tool-call" && e.signature === "s1")).toBe(true);
  });

  it("delivers a tool's image as a following user message", () => {
    const messages = buildOpenAIMessages({ model: "m", messages: round });
    const last = messages.at(-1) as { role: string; content: Array<{ type: string; image_url?: { url: string } }> };
    expect(last.role).toBe("user");
    expect(last.content.at(-1)?.image_url?.url).toBe("data:image/jpeg;base64,QQ==");
    expect(messages[2]).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });
});

describe("ollama", () => {
  function ndjson(lines: unknown[]): Response {
    return new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { status: 200 });
  }

  it("streams text and gives repeated tool calls separate ids", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ndjson([
      { message: { content: "Hi" } },
      { message: { tool_calls: [{ function: { name: "Ping", arguments: { note: "a" } } }, { function: { name: "Ping", arguments: { note: "b" } } }] } },
      { done: true, prompt_eval_count: 5, eval_count: 6 },
    ])));
    const events = await drain(new OllamaAdapter().stream({ model: "m", messages: [ask] }, auth, new AbortController().signal));
    expect(textOf(events)).toBe("Hi");
    const ids = events.flatMap((e) => (e.type === "tool-call" ? [e.id] : []));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("sends tool arguments as an object and images in its own field", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ndjson([{ done: true }]));
    vi.stubGlobal("fetch", fetchMock);
    const messages: CanonicalMessage[] = [
      { id: "u", role: "user", blocks: [{ kind: "text", text: "look" }, { kind: "image", mediaType: "image/png", data64: "QQ==" }] },
      { id: "a", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "c", toolName: "Ping", input: { note: "x" } }] },
      { id: "r", role: "user", blocks: [{ kind: "tool_result", toolUseId: "c", content: [{ kind: "text", text: "pong" }] }] },
    ];
    await drain(new OllamaAdapter().stream({ model: "m", messages, tools: [tool] }, auth, new AbortController().signal));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1].body)) as { messages: Array<Record<string, unknown>> };
    expect(body.messages[0]).toEqual({ role: "user", content: "look", images: ["QQ=="] });
    const assistant = body.messages[1] as { content: string; tool_calls: Array<{ function: { arguments: unknown } }> };
    expect(assistant.content).toBe("");
    expect(assistant.tool_calls[0]?.function.arguments).toEqual({ note: "x" });
    expect(body.messages[2]).toMatchObject({ role: "tool", content: "pong" });
  });

  it("says plainly when it is not running", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    const events = await drain(new OllamaAdapter().stream({ model: "m", messages: [ask] }, auth, new AbortController().signal));
    expect(events.some((e) => e.type === "error" && e.error.detail.includes("not reachable"))).toBe(true);
  });
});

describe("anthropic", () => {
  it("streams text and a tool call, with the key in a header", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response([
      { type: "message_start", message: { usage: { input_tokens: 2, cache_read_input_tokens: 8 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Ping" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"note\":\"x\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    ].map((c) => "data: " + JSON.stringify(c) + "\n\n").join(""), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const events = await drain(new AnthropicAdapter().stream(
      { model: "claude-opus-5-5", messages: [ask], tools: [tool] },
      auth,
      new AbortController().signal,
    ));
    expect(textOf(events)).toBe("Hi");
    expect(JSON.parse(argsOf(events))).toEqual({ note: "x" });
    expect(events.some((e) => e.type === "usage" && e.inputTokens === 10)).toBe(true);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
  });

  it("imports the account's model list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5", max_input_tokens: 1000000, max_tokens: 128000, capabilities: { image_input: { supported: true }, thinking: { supported: true } } }],
    }), { status: 200 })));
    const [model] = await new AnthropicAdapter().listModels(auth);
    expect(model).toMatchObject({ id: "claude-opus-5-5", contextWindow: 1000000, maxOutputTokens: 128000, source: "discovered" });
  });
});
