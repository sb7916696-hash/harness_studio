import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
// @ts-expect-error — plain .mjs fixture server (packages/test-support/fake-llm-server.mjs)
import { createMockLlmServer } from "../../test-support/fake-llm-server.mjs";
import { streamOpenAIStyle } from "../src/adapters/openai-style.js";
import type { HarnessModelRequest, ProviderEvent } from "../src/types.js";

let server: Server | undefined;
let port = 0;

beforeAll(async () => {
  server = await createMockLlmServer(0);
  const addr = server.address();
  port = typeof addr === "object" && addr !== null ? addr.port : 0;
});

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

function req(model: string): HarnessModelRequest {
  return {
    model,
    system: "be brief",
    messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "hello" }] }],
  };
}

async function collect(iter: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function stream(model: string, authorized = true) {
  return streamOpenAIStyle(req(model), {
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    headers: authorized ? { authorization: "Bearer test-key" } : {},
    model,
    signal: new AbortController().signal,
  });
}

describe("streamOpenAIStyle against the fixture server", () => {
  it("text scenario: deltas → usage → single finish stop", async () => {
    const events = await collect(stream("mock/text"));
    expect(events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text).join("")).toBe(
      "Hello world",
    );
    expect(events.filter((e) => e.type === "usage")).toEqual([{ type: "usage", inputTokens: 12, outputTokens: 5 }]);
    const finishes = events.filter((e) => e.type === "finish");
    expect(finishes).toEqual([{ type: "finish", reason: "stop" }]);
    // usage strictly precedes the finish event
    expect(events.findIndex((e) => e.type === "usage")).toBeLessThan(events.findIndex((e) => e.type === "finish"));
  });

  it("tool scenario: id/name from the start delta, args accumulated across fragments", async () => {
    const events = await collect(stream("mock/tool"));
    const calls = events.filter((e): e is Extract<ProviderEvent, { type: "tool-call" }> => e.type === "tool-call");
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.id).toBe("call_mock_1");
    expect(calls[0]?.name).toBe("get_weather");
    expect(calls.map((c) => c.argsDelta).join("")).toBe('{"city":"Paris","unit":"c"}');
    expect(events.at(-1)).toEqual({ type: "finish", reason: "tool_use" });
  });

  it("reasoning scenario: reasoning_content becomes thinking-delta", async () => {
    const events = await collect(stream("mock/reasoning"));
    const thinking = events.filter((e): e is Extract<ProviderEvent, { type: "thinking-delta" }> => e.type === "thinking-delta");
    expect(thinking.map((t) => t.text).join("")).toBe("Let me think step by step.");
    expect(events.some((e) => e.type === "text-delta")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  });

  it("429 + Retry-After maps to a rate_limit error event with backoff hint", async () => {
    const events = await collect(stream("mock/error"));
    expect(events).toHaveLength(1);
    const err = events[0] as Extract<ProviderEvent, { type: "error" }>;
    expect(err.type).toBe("error");
    expect(err.error.kind).toBe("rate_limit");
    expect(err.error.retryAfterMs).toBe(2000);
    expect(events.some((e) => e.type === "finish")).toBe(false);
  });

  it("missing bearer token maps to an auth error", async () => {
    const events = await collect(stream("mock/text", false));
    expect(events).toHaveLength(1);
    const err = events[0] as Extract<ProviderEvent, { type: "error" }>;
    expect(err.error.kind).toBe("auth");
  });

  it("HTTP 402 insufficient credits maps to a payment_required error", async () => {
    const events = await collect(stream("mock/credits"));
    expect(events).toHaveLength(1);
    const err = events[0] as Extract<ProviderEvent, { type: "error" }>;
    expect(err.type).toBe("error");
    expect(err.error.kind).toBe("payment_required");
    expect(err.error.status).toBe(402);
  });
});

describe("user messages with several blocks", () => {
  it("joins several text blocks into one string (bare strings in a list are invalid)", async () => {
    const { buildOpenAIMessages } = await import("../src/adapters/openai-style.js");
    const req = { model: "m", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "clear the folder" }, { kind: "text", text: "<harness_reminder>brief</harness_reminder>" }] }] } as unknown as HarnessModelRequest;
    const user = buildOpenAIMessages(req).find((m) => m.role === "user")!;
    expect(user.content).toBe("clear the folder\n\n<harness_reminder>brief</harness_reminder>");
  });

  it("sends text as {type: text} parts when images are present", async () => {
    const { buildOpenAIMessages } = await import("../src/adapters/openai-style.js");
    const req = { model: "m", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "what is this?" }, { kind: "image", mediaType: "image/png", data64: "AAAA" }] }] } as unknown as HarnessModelRequest;
    const content = buildOpenAIMessages(req).find((m) => m.role === "user")!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "text", text: "what is this?" });
    expect(content[1]!.type).toBe("image_url");
  });
});

describe("user messages with several blocks", () => {
  it("joins several text blocks into one string (bare strings in a list are invalid)", async () => {
    const { buildOpenAIMessages } = await import("../src/adapters/openai-style.js");
    const req = { model: "m", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "clear the folder" }, { kind: "text", text: "<harness_reminder>brief</harness_reminder>" }] }] } as unknown as HarnessModelRequest;
    const user = buildOpenAIMessages(req).find((m) => m.role === "user")!;
    expect(user.content).toBe("clear the folder\n\n<harness_reminder>brief</harness_reminder>");
  });

  it("sends text as {type: text} parts when images are present", async () => {
    const { buildOpenAIMessages } = await import("../src/adapters/openai-style.js");
    const req = { model: "m", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "what is this?" }, { kind: "image", mediaType: "image/png", data64: "AAAA" }] }] } as unknown as HarnessModelRequest;
    const content = buildOpenAIMessages(req).find((m) => m.role === "user")!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "text", text: "what is this?" });
    expect(content[1]!.type).toBe("image_url");
  });
});
