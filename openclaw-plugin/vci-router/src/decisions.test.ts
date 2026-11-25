import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DecisionBatchV2 } from "openclaw/plugin-sdk/decisions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVciProvider } from "./decisions.js";
import type { FailureRecord } from "./causes.js";
import { VciWorkerError, type DecidePayload, type WorkerAnswer } from "./protocol.js";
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
        cause: "unsupported",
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
      cause: "unsupported",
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
        cause: "invalid_reply",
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
    ["crash-always", "", "transport", "unreachable"],
    ["garbage", "", "invalid-response", "invalid_reply"],
    ["wrong-id", "", "invalid-response", "invalid_reply"],
    ["invalid-reply", "", "invalid-response", "invalid_reply"],
    ["ok-false", "invalid_reply", "invalid-response", "invalid_reply"],
    ["ok-false", "bad_request", "unsupported-input", "unsupported"],
    ["ok-false", "model_error", "transport", "unreachable"],
    ["ok-false", "unreachable", "transport", "unreachable"],
    ["ok-false", "low_confidence", "transport", "low_confidence"],
    ["ok-false", "timeout", "transport", "timeout"],
    ["ok-false", "unsupported_task", "transport", "unreachable"],
    ["no-ready", "", "transport", "unreachable"],
  ] as const)(
    "is unavailable (%s %s -> %s, cause %s) and never invents an answer",
    async (mode, argument, reason, cause) => {
      const { provider } = withWorker(mode, argument);
      expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toEqual({
        status: "unavailable",
        reason,
        cause,
      });
    },
  );

  it("is unavailable when the worker is too slow", async () => {
    const { provider } = withWorker("hang", "", 200);
    const started = Date.now();
    expect(await provider.evaluate(routeBatch("fix it"), providerContext())).toEqual({
      status: "unavailable",
      reason: "transport",
      cause: "timeout",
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
    ).toEqual({ status: "unavailable", reason: "transport", cause: "timeout" });
  });

  it("rejects oversized input as unsupported without a model call", async () => {
    const { provider } = withWorker("ok");
    expect(await provider.evaluate(routeBatch("x".repeat(70_000)), providerContext())).toEqual({
      status: "unavailable",
      reason: "unsupported-input",
      cause: "unsupported",
    });
  });

  it("closes the request when admission is already revoked", async () => {
    const { provider, logs } = withWorker("ok");
    expect(
      await provider.evaluate(routeBatch("fix it"), providerContext({ isAdmissible: () => false })),
    ).toEqual({ status: "unavailable", reason: "transport", cause: "unreachable" });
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
        cause: "unreachable",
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

describe("distinct failure causes", () => {
  it("opens a circuit after repeated unreachable failures and answers circuit_open without starting the worker", async () => {
    const decide = vi.fn<(payload: DecidePayload) => Promise<WorkerAnswer>>();
    decide.mockRejectedValue(new VciWorkerError("unavailable", "unreachable"));
    let now = 1_000;
    const records: FailureRecord[] = [];
    const provider = createVciProvider(
      { decide },
      {
        requestTimeoutMs: 1000,
        warn: () => {},
        record: (r) => records.push(r),
        breaker: { threshold: 2, cooldownMs: 10_000, now: () => now },
      },
    );
    const ask = () => provider.evaluate(routeBatch("fix it"), providerContext());
    expect(await ask()).toMatchObject({ cause: "unreachable" });
    expect(await ask()).toMatchObject({ cause: "unreachable" });
    expect(await ask()).toEqual({ status: "unavailable", reason: "transport", cause: "circuit_open" });
    expect(decide).toHaveBeenCalledTimes(2);
    now += 10_001; // cooldown over: one probe goes through
    decide.mockResolvedValue({ reply: { kind: "route", intent: "bug_fix", level: "easy", time: "short" } });
    expect(await ask()).toMatchObject({ status: "ok" });
    expect(decide).toHaveBeenCalledTimes(3);
    expect(records.map((r) => r.cause)).toEqual(["unreachable", "unreachable", "circuit_open"]);
  });

  it("records the cause, the legacy reason and a hash key, never the request text", async () => {
    const records: FailureRecord[] = [];
    const decide = vi.fn<(payload: DecidePayload) => Promise<WorkerAnswer>>();
    decide.mockRejectedValue(new VciWorkerError("worker-error", "low_confidence"));
    const provider = createVciProvider(
      { decide },
      { requestTimeoutMs: 1000, warn: () => {}, record: (r) => records.push(r) },
    );
    await provider.evaluate(routeBatch(`Fix ${SECRET}`), providerContext());
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ cause: "low_confidence", reason: "transport", workerCode: "low_confidence" });
    expect(records[0]?.key).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });
});
