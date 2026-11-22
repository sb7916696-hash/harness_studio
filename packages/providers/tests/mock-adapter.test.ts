import { describe, expect, it } from "vitest";
import { MockProvider, type MockStep } from "@harness-studio/test-support";
import type { HarnessModelRequest, ProviderAuthContext, ProviderEvent } from "../src/types.js";

const CTX: ProviderAuthContext = {
  getSecret: async () => {
    throw new Error("mock has no secrets");
  },
};

const REQ: HarnessModelRequest = {
  model: "mock-scripted",
  system: "be brief",
  messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "hello" }] }],
};

async function collect(iter: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("MockProvider", () => {
  it("replays a scripted text → usage → finish flow in order", async () => {
    const script: MockStep[] = [
      { type: "text", chunks: ["Hello", " world"] },
      { type: "usage", inputTokens: 5, outputTokens: 9 },
      { type: "finish", reason: "stop" },
    ];
    const mock = new MockProvider({ scripts: [script] });
    const events = await collect(mock.stream(REQ, CTX, new AbortController().signal));

    expect(events.map((e) => e.type)).toEqual(["text-delta", "text-delta", "usage", "finish"]);
    expect(events[3]).toEqual({ type: "finish", reason: "stop" });
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.messages[0]?.blocks[0]).toEqual({ kind: "text", text: "hello" });
  });

  it("emits tool-call steps with accumulated args chunks", async () => {
    const mock = new MockProvider({
      scripts: [[
        { type: "tool", name: "get_weather", input: { city: "Paris" }, argChunks: ['{"city":', '"Paris"}'] },
        { type: "finish", reason: "tool_use" },
      ]],
    });
    const events = await collect(mock.stream(REQ, CTX, new AbortController().signal));
    const calls = events.filter((e): e is Extract<ProviderEvent, { type: "tool-call" }> => e.type === "tool-call");
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.argsDelta).join("")).toBe('{"city":"Paris"}');
    expect(events.at(-1)).toEqual({ type: "finish", reason: "tool_use" });
  });

  it("emits an error step and stops (no finish event)", async () => {
    const mock = new MockProvider({
      scripts: [[
        { type: "text", chunks: ["partial"] },
        { type: "error", detail: "boom", kind: "rate_limit" },
        { type: "finish", reason: "stop" },
      ]],
    });
    const events = await collect(mock.stream(REQ, CTX, new AbortController().signal));
    expect(events.at(-1)?.type).toBe("error");
    const err = events.at(-1) as Extract<ProviderEvent, { type: "error" }>;
    expect(err.error.kind).toBe("rate_limit");
    expect(events.some((e) => e.type === "finish")).toBe(false);
  });

  it("emits exactly one abort finish when the signal breaks mid-script", async () => {
    const controller = new AbortController();
    const mock = new MockProvider({
      scripts: [[
        { type: "text", chunks: ["a", "b"] },
        { type: "finish", reason: "stop" },
      ]],
      delayMs: 1,
    });
    const draining = collect(mock.stream(REQ, CTX, controller.signal));
    controller.abort();
    const events = await draining;
    const finishes = events.filter((e) => e.type === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toEqual({ type: "finish", reason: "aborted" });
  });

  it("treats an already-aborted signal as a single abort finish", async () => {
    const mock = new MockProvider({ scripts: [[{ type: "text", chunks: ["x"] }, { type: "finish", reason: "stop" }]] });
    const controller = new AbortController();
    controller.abort();
    const events = await collect(mock.stream(REQ, CTX, controller.signal));
    expect(events).toEqual([{ type: "finish", reason: "aborted" }]);
  });

  it("falls back to a default script when none is queued", async () => {
    const mock = new MockProvider();
    const events = await collect(mock.stream(REQ, CTX, new AbortController().signal));
    expect(events).toEqual([
      { type: "text-delta", text: "(mock: no script queued)" },
      { type: "finish", reason: "stop" },
    ]);
  });
});
