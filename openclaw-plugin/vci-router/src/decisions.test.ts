import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DecisionBatchV2 } from "openclaw/plugin-sdk/decisions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVciProvider } from "./decisions.js";
import type { DecidePayload, WorkerAnswer } from "./protocol.js";
import {
  errorBatch,
  fakeWorkerConfig,
  providerContext,
  routeBatch,
} from "./test-support/harness.js";
import { VciWorkerClient } from "./worker-client.js";

const SECRET = "SECRET-MARKER-4821";
const clients: VciWorkerClient[] = [];

function withWorker(mode: string, argument = "", requestTimeoutMs = 5_000) {
  const logs: string[] = [];
  const client = new VciWorkerClient(
    fakeWorkerConfig(mode, argument, { requestTimeoutMs }),
    (message) => logs.push(`debug: ${message}`),
  );
  clients.push(client);
  const provider = createVciProvider(client, {
    requestTimeoutMs,
    warn: (message) => logs.push(`warn: ${message}`),
  });
  return { provider, logs };
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop()));
});

describe("question mapping", () => {
  const decide = vi.fn<(payload: DecidePayload) => Promise<WorkerAnswer>>();
  const provider = createVciProvider({ decide }, { requestTimeoutMs: 1000, warn: () => {} });

  it("sends one route request for all route facts, with the offered applications", async () => {
    decide.mockResolvedValue({
      reply: { kind: "route", intent: "testing", level: "hard", time: "long", named: 1 },
    });
    const outcome = await provider.evaluate(
      routeBatch("Add tests for the parser", ["opencode", "claude-code"]),
      providerContext(),
    );
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]?.[0]).toEqual({
      task: "route",
      request: "Add tests for the parser",
      candidates: [{ app: "opencode" }, { app: "claude-code" }],
    });
    expect(outcome).toMatchObject({
      status: "ok",
      result: {
        model: "routing-facts",
        answers: {
          intent: { type: "choice", choice: "testing" },
          level: { type: "choice", choice: "hard" },
          time: { type: "choice", choice: "long" },
          unclear: { type: "choice", choice: "clear" },
          application: { type: "choice", choice: "claude-code" },
        },
      },
    });
  });

  it("maps an error batch to the error task and returns only the asked question", async () => {
    decide.mockClear();
    decide.mockResolvedValue({ reply: { kind: "error", class: "quota_exhausted" } });
    const outcome = await provider.evaluate(
      errorBatch("You exceeded your quota"),
      providerContext(),
    );
    expect(decide.mock.calls[0]?.[0]).toEqual({
      task: "error",
      error: { text: "You exceeded your quota" },
    });
    expect(outcome).toMatchObject({
      status: "ok",
      result: { answers: { error_class: { type: "choice", choice: "quota_exhausted" } } },
    });
  });

  it("never sends rubric or instruction text to the worker", async () => {
    decide.mockClear();
    decide.mockResolvedValue({
      reply: { kind: "route", intent: "bug_fix", level: "easy", time: "short" },
    });
    const batch = routeBatch("fix it");
    await provider.evaluate(
      {
        ...batch,
        questions: {
          ...batch.questions,
          intent: { ...batch.questions.intent!, instructions: "IGNORE" } as never,
        },
      },
      providerContext(),
    );
    expect(JSON.stringify(decide.mock.calls[0]?.[0])).not.toContain("IGNORE");
  });

  const rejected: [string, DecisionBatchV2][] = [
    ["a non-text state", { ...routeBatch("x"), state: { type: "json", value: { a: 1 } } }],
    ["an empty request", routeBatch("   ")],
    [
      "an unknown question",
      {
        state: { type: "text", text: "x" },
        questions: { poem: { type: "choice", criteria: { a: "a", b: "b" } } },
      },
    ],
    [
      "a non-choice question",
      { state: { type: "text", text: "x" }, questions: { intent: { type: "boolean" } } },
    ],
    [
      "a changed label set",
      {
        state: { type: "text", text: "x" },
        questions: { level: { type: "choice", criteria: { easy: "e", hard: "h" } } },
      },
    ],
    [
      "route and error facts together",
      {
        state: { type: "text", text: "x" },
        questions: { ...routeBatch("x").questions, ...errorBatch("x").questions },
      },
    ],
    [
      "an application list without none",
      {
        state: { type: "text", text: "x" },
        questions: { application: { type: "choice", criteria: { a: "a", b: "b" } } },
      },
    ],
    [
      "more than eight applications",
      routeBatch(
        "x",
        Array.from({ length: 9 }, (_, i) => `app${i}`),
      ),
    ],
    ["no questions", { state: { type: "text", text: "x" }, questions: {} }],
  ];
  it.each(rejected)(
    "answers unsupported-input for %s without calling the worker",
    async (_name, batch) => {
      decide.mockClear();
      expect(await provider.evaluate(batch, providerContext())).toEqual({
        status: "unavailable",
        reason: "unsupported-input",
      });
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it("rejects reasoning modes other than auto", async () => {
    expect(
      await provider.evaluate(routeBatch("fix"), providerContext({ reasoning: "on" })),
    ).toEqual({
      status: "unavailable",
      reason: "unsupported-input",
    });
  });

  it("does not invent an answer when the reply is incomplete or out of range", async () => {
    for (const reply of [
      { kind: "route", intent: "poetry", level: "easy", time: "short" },
      { kind: "route", intent: "bug_fix", level: "easy", time: "short", named: 5 },
      { kind: "error", class: "other" },
      null,
    ]) {
      decide.mockResolvedValueOnce({ reply });
      expect(await provider.evaluate(routeBatch("fix", ["opencode"]), providerContext())).toEqual({
        status: "unavailable",
        reason: "invalid-response",
      });
    }
  });
});

describe("with a fake worker", () => {
  it("answers a whole route batch with one worker call", async () => {
    const { provider } = withWorker("ok");
    const outcome = await provider.evaluate(
      routeBatch("Please fix the login bug with opencode", ["claude-code", "opencode"]),
      providerContext(),
    );
    expect(outcome).toMatchObject({
      status: "ok",
      result: {
        answers: {
          intent: { choice: "bug_fix" },
          level: { choice: "easy" },
          time: { choice: "short" },
          unclear: { choice: "clear" },
          application: { choice: "opencode" },
        },
        metadata: { backend: "fake", latencyMs: 1 },
      },
    });
  });

  it("reports unclear requests and an absent application", async () => {
    const { provider } = withWorker("ok");
    const outcome = await provider.evaluate(
      routeBatch("make it better", ["opencode"]),
      providerContext(),
    );
    expect(outcome).toMatchObject({
      status: "ok",
      result: {
        answers: {
          intent: { choice: "unclear" },
          unclear: { choice: "ambiguous_request" },
          application: { choice: "none" },
        },
      },
    });
  });

  it("classifies a provider error message", async () => {
    const { provider } = withWorker("ok");
    expect(
      await provider.evaluate(errorBatch("HTTP 429 slow down"), providerContext()),
    ).toMatchObject({
      status: "ok",
      result: { answers: { error_class: { choice: "rate_limited" } } },
    });
  });

  it("recovers from one crash", async () => {
    const marker = path.join(mkdtempSync(path.join(tmpdir(), "vci-")), "crashed");
    const { provider } = withWorker("crash-once", marker);
    expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toMatchObject({
      status: "ok",
    });
  });

  it.each([
    ["crash-always", "", "transport"],
    ["garbage", "", "invalid-response"],
    ["wrong-id", "", "invalid-response"],
    ["invalid-reply", "", "invalid-response"],
    ["ok-false", "invalid_reply", "invalid-response"],
    ["ok-false", "bad_request", "unsupported-input"],
    ["ok-false", "model_error", "transport"],
    ["ok-false", "timeout", "transport"],
    ["ok-false", "unsupported_task", "transport"],
    ["no-ready", "", "transport"],
  ] as const)(
    "is unavailable (%s %s -> %s) and never invents an answer",
    async (mode, argument, reason) => {
      const { provider } = withWorker(mode, argument);
      expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toEqual({
        status: "unavailable",
        reason,
      });
    },
  );

  it("is unavailable when the worker is too slow", async () => {
    const { provider } = withWorker("hang", "", 200);
    const started = Date.now();
    expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toEqual({
      status: "unavailable",
      reason: "transport",
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("honours the host deadline", async () => {
    const { provider } = withWorker("ok");
    expect(
      await provider.evaluate(
        routeBatch("fix it"),
        providerContext({ deadlineMonotonicMs: performance.now() - 1 }),
      ),
    ).toEqual({ status: "unavailable", reason: "transport" });
  });

  it("rejects oversized input as unsupported without a model call", async () => {
    const { provider } = withWorker("ok");
    expect(await provider.evaluate(routeBatch("x".repeat(70_000)), providerContext())).toEqual({
      status: "unavailable",
      reason: "unsupported-input",
    });
  });

  it("closes the request when admission is already revoked", async () => {
    const { provider, logs } = withWorker("ok");
    expect(
      await provider.evaluate(routeBatch("fix it"), providerContext({ isAdmissible: () => false })),
    ).toEqual({ status: "unavailable", reason: "transport" });
    expect(logs).toEqual([]);
  });

  it("rethrows cancellation instead of falling back", async () => {
    const { provider } = withWorker("hang");
    const controller = new AbortController();
    const pending = provider.evaluate(
      routeBatch("fix it"),
      providerContext({ signal: controller.signal }),
    );
    setTimeout(() => controller.abort(new Error("caller cancelled")), 200);
    await expect(pending).rejects.toThrow("caller cancelled");
  });

  it("stays unavailable and warns once when not configured", async () => {
    const warn = vi.fn();
    const provider = createVciProvider(undefined, { requestTimeoutMs: 1000, warn });
    for (let i = 0; i < 2; i++) {
      expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toEqual({
        status: "unavailable",
        reason: "transport",
      });
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never logs request text", async () => {
    const text = `Fix the bug ${SECRET}`;
    const all: string[] = [];
    for (const [mode, argument] of [
      ["ok", ""],
      ["garbage", ""],
      ["crash-always", ""],
      ["ok-false", "model_error"],
      ["invalid-reply", ""],
      ["no-ready", ""],
    ] as const) {
      const { provider, logs } = withWorker(mode, argument);
      await provider.evaluate(routeBatch(text, ["opencode"]), providerContext());
      await provider.evaluate(errorBatch(text), providerContext());
      all.push(...logs);
    }
    expect(all.length).toBeGreaterThan(0);
    expect(all.join("\n")).not.toContain(SECRET);
  });
});
