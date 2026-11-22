/**
 * Regressions from real API-key failures: each case here broke a live provider.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { AnthropicAdapter, usesLegacyThinking } from "../src/adapters/anthropic.js";
import { GeminiAdapter, buildGeminiContents } from "../src/adapters/gemini.js";
import { OpenRouterAdapter } from "../src/adapters/openrouter.js";
import { recoverRequestBody } from "../src/adapters/openai-style.js";
import { toGeminiTools } from "../src/normalize-tools.js";
import { formatProviderError, type HarnessModelRequest, type ProviderEvent } from "../src/types.js";

const auth = { getSecret: async () => "test-key" };

function sse(events: unknown[]): Response {
  const body = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function drain(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

const user = (text: string): CanonicalMessage => ({ id: "u", role: "user", blocks: [{ kind: "text", text }] });

afterEach(() => vi.unstubAllGlobals());

describe("anthropic request shape", () => {
  async function requestBody(req: HarnessModelRequest): Promise<Record<string, unknown>> {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => sse([{ type: "message_stop" }]));
    vi.stubGlobal("fetch", fetchMock);
    await drain(new AnthropicAdapter().stream(req, auth, new AbortController().signal));
    return JSON.parse(String(fetchMock.mock.calls[0]?.[1].body)) as Record<string, unknown>;
  }

  it("sends adaptive thinking on current models, which reject budget_tokens", async () => {
    const body = await requestBody({
      model: "claude-opus-5-5",
      messages: [user("hi")],
      temperature: 0.5,
      metadata: { thinking: true },
    });
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.temperature).toBeUndefined();
  });

  it("keeps budget_tokens for models from before adaptive thinking", async () => {
    const body = await requestBody({ model: "claude-haiku-4-5", messages: [user("hi")], metadata: { thinking: true } });
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("classifies model generations", () => {
    for (const legacy of ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5", "claude-3-5-sonnet-latest"]) {
      expect(usesLegacyThinking(legacy)).toBe(true);
    }
    for (const current of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-opus-4-8"]) {
      expect(usesLegacyThinking(current)).toBe(false);
    }
  });

  it("completes a no-argument tool call that streamed no input", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Now" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } },
      { type: "content_block_stop", index: 0 },
    ])));
    const events = await drain(new AnthropicAdapter().stream(
      { model: "claude-opus-5-5", messages: [user("hi")] }, auth, new AbortController().signal,
    ));
    const args = events.filter((e) => e.type === "tool-call").map((e) => (e as { argsDelta: string }).argsDelta).join("");
    expect(args).toBe("{}");
  });

  it("reports a refusal instead of ending with an empty answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { category: "cyber", explanation: null } } },
    ])));
    const events = await drain(new AnthropicAdapter().stream(
      { model: "claude-opus-5-5", messages: [user("hi")] }, auth, new AbortController().signal,
    ));
    expect(events.some((e) => e.type === "error" && e.error.detail.includes("cyber"))).toBe(true);
  });
});

describe("gemini tool rounds", () => {
  const round: CanonicalMessage[] = [
    user("ping"),
    {
      id: "a",
      role: "assistant",
      blocks: [{ kind: "tool_use", toolUseId: "call_1", toolName: "Ping", input: { note: "hi" }, signature: "sig-1" }],
    },
    { id: "r", role: "user", blocks: [{ kind: "tool_result", toolUseId: "call_1", content: [{ kind: "text", text: "pong" }] }] },
  ];

  it("replays the signed functionCall before its functionResponse", () => {
    const contents = buildGeminiContents({ model: "gemini-flash-latest", messages: round });
    expect(contents[1]).toEqual({
      role: "model",
      parts: [{ functionCall: { name: "Ping", args: { note: "hi" } }, thoughtSignature: "sig-1" }],
    });
    expect(contents[2]?.parts[0]?.functionResponse?.name).toBe("Ping");
  });

  it("keeps the key out of the request URL", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => sse([{ candidates: [{ finishReason: "STOP" }] }]));
    vi.stubGlobal("fetch", fetchMock);
    await drain(new GeminiAdapter().stream({ model: "gemini-flash-latest", messages: [user("hi")] }, auth, new AbortController().signal));
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("test-key");
    expect((fetchMock.mock.calls[0]?.[1].headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
  });

  it("gives every call a unique id, so later turns cannot collide", async () => {
    const call = { candidates: [{ content: { parts: [{ functionCall: { name: "Ping", args: {} } }] }, finishReason: "STOP" }] };
    vi.stubGlobal("fetch", vi.fn(async () => sse([call])));
    const adapter = new GeminiAdapter();
    const signal = new AbortController().signal;
    const req = { model: "gemini-flash-latest", messages: [user("hi")] };
    const idOf = (events: ProviderEvent[]): string | undefined =>
      events.flatMap((e) => (e.type === "tool-call" ? [e.id] : []))[0];
    expect(idOf(await drain(adapter.stream(req, auth, signal)))).not.toBe(idOf(await drain(adapter.stream(req, auth, signal))));
  });

  it("sanitizes schemas without deleting properties named like keywords", () => {
    const [tools] = toGeminiTools([{
      name: "Make",
      description: "d",
      parameters: {
        $schema: "x",
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: ["string", "null"], default: "a" },
          count: { type: "integer", exclusiveMinimum: 0 },
        },
      },
    }]);
    expect(tools?.functionDeclarations[0]?.parameters).toEqual({
      type: "object",
      properties: { title: { type: "string", nullable: true }, count: { type: "integer" } },
    });
  });

  it("omits parameters for a tool with no properties", () => {
    const [tools] = toGeminiTools([{ name: "Now", description: "d", parameters: { type: "object", properties: {} } }]);
    expect(tools?.functionDeclarations[0]?.parameters).toBeUndefined();
  });
});

describe("openrouter", () => {
  it("tests the key against an endpoint that actually checks it", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await new OpenRouterAdapter().testConnection(auth);
    expect(result.ok).toBe(false);
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/key$/);
  });

  it("reads tool support and output limits per model", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{
        id: "x/chat-only:free",
        pricing: { prompt: "0", completion: "0" },
        supported_parameters: ["max_tokens"],
        top_provider: { max_completion_tokens: 2048 },
      }],
    }), { status: 200 })));
    const [model] = await new OpenRouterAdapter().listModels(auth);
    expect(model?.supportsTools).toBe(false);
    expect(model?.maxOutputTokens).toBe(2048);
  });
});

describe("recoverRequestBody", () => {
  it("lowers max_tokens to what the account can afford", () => {
    const body: Record<string, unknown> = { max_tokens: 16000 };
    expect(recoverRequestBody(body, 402, "You requested up to 16000 tokens, but can only afford 1234.")).toBe(true);
    expect(body.max_tokens).toBe(1234);
  });

  it("does not retry an account with effectively no balance", () => {
    expect(recoverRequestBody({ max_tokens: 16000 }, 402, "can only afford 10")).toBe(false);
    expect(recoverRequestBody({ max_tokens: 16000 }, 402, "Insufficient credits")).toBe(false);
  });

  it("switches to max_completion_tokens when asked", () => {
    const body: Record<string, unknown> = { max_tokens: 16000 };
    expect(recoverRequestBody(body, 400, "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.")).toBe(true);
    expect(body).toEqual({ max_completion_tokens: 16000 });
  });

  it("applies a model's stated limit", () => {
    const body: Record<string, unknown> = { max_tokens: 16000 };
    expect(recoverRequestBody(body, 400, "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]")).toBe(true);
    expect(body.max_tokens).toBe(8192);
  });

  it("drops stream_options when the endpoint refuses it", () => {
    const body: Record<string, unknown> = { stream_options: { include_usage: true } };
    expect(recoverRequestBody(body, 400, "unknown field stream_options")).toBe(true);
    expect(body.stream_options).toBeUndefined();
  });

  it("leaves unrelated failures alone", () => {
    expect(recoverRequestBody({ max_tokens: 100 }, 400, "messages: field required")).toBe(false);
    expect(recoverRequestBody({ max_tokens: 100 }, 500, "max_tokens")).toBe(false);
  });
});

describe("rate limits versus billing", () => {
  const gemini429 = JSON.stringify({
    error: {
      code: 429,
      message: "You exceeded your current quota, please check your plan. Please retry in 31.2s.",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "31s" }],
    },
  });

  it("treats a per-minute limit as a wait, and reads the delay from the body", async () => {
    const { expectOk } = await import("../src/sse.js");
    const failure = await expectOk(new Response(gemini429, { status: 429 }), "x").catch((e: unknown) => e) as { providerError: { kind: string; retryAfterMs?: number } };
    expect(failure.providerError.kind).toBe("rate_limit");
    expect(failure.providerError.retryAfterMs).toBe(31_000);
  });

  it("still treats a true billing failure as billing", async () => {
    const { expectOk } = await import("../src/sse.js");
    const body = JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", code: "insufficient_quota" } });
    const failure = await expectOk(new Response(body, { status: 429 }), "x").catch((e: unknown) => e) as { providerError: { kind: string } };
    expect(failure.providerError.kind).toBe("payment_required");
  });

  it("does not leave punctuation on a billing link", () => {
    const text = formatProviderError(
      { kind: "payment_required", status: 402, detail: JSON.stringify({ error: { message: "Add credits at https://x.example/billing." } }) },
      { providerName: "P" },
    );
    expect(text).toContain("https://x.example/billing.");
    expect(text).not.toContain("billing..");
  });
});

describe("formatProviderError", () => {
  it("names the actual cause when a gateway wraps an upstream failure", () => {
    const text = formatProviderError({
      kind: "rate_limit",
      status: 429,
      detail: JSON.stringify({ error: { message: "Provider returned error", metadata: { raw: "model is rate-limited upstream" } } }),
    });
    expect(text).toBe("model is rate-limited upstream (rate_limit)");
  });

  it("doesn't call a missing key rejected", () => {
    const text = formatProviderError({ kind: "auth", detail: "no API key configured (Settings → Providers)" }, { providerName: "Anthropic" });
    expect(text).toContain("Anthropic needs an API key");
    expect(text).not.toContain("rejected");
  });

  it("tells the user where to fix a rejected key", () => {
    const text = formatProviderError(
      { kind: "auth", status: 401, detail: JSON.stringify({ error: { message: "invalid x-api-key" } }) },
      { providerName: "Anthropic" },
    );
    expect(text).toContain("Anthropic rejected the API key");
    expect(text).toContain("Settings");
  });
});
