/**
 * Phase 6 fault-injection suite (master §10.1/§10.2 error paths).
 *
 * Each case owns a short-lived app instance so the fault it injects (a slow
 * provider, a suspended tool call, a poisoned transcript) cannot leak into the
 * other suites. Everything runs against the real Fastify surface over a real
 * socket, because half of these behaviours only exist on the wire.
 */
import { describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { MockStep } from "@harness-studio/providers";
import {
  SseClient,
  createMockSession,
  errorCode,
  makeTestApp,
  makeWorkspace,
  textScript,
  waitFor,
  type TestApp,
  type TestAppOptions,
} from "./helpers.js";

interface Started {
  app: TestApp;
  baseUrl: string;
}

async function startApp(opts: TestAppOptions = {}): Promise<Started> {
  const app = makeTestApp(opts);
  await app.app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.app.server.address() as AddressInfo;
  return { app, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stop(started: Started): Promise<void> {
  await started.app.app.close();
}

async function detail(started: Started, id: string): Promise<Record<string, unknown>> {
  const response = await started.app.app.inject({ method: "GET", url: `/api/sessions/${id}` });
  expect(response.statusCode).toBe(200);
  return response.json() as Record<string, unknown>;
}

function submit(started: Started, id: string, content: string): Promise<Response> {
  return fetch(`${started.baseUrl}/api/sessions/${id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
}

function eventsUrl(started: Started, id: string): string {
  return `${started.baseUrl}/api/sessions/${id}/events`;
}

/** A helper so every suspension test reads the one event it cares about. */
async function openStream(started: Started, id: string): Promise<SseClient> {
  const client = await SseClient.connect(eventsUrl(started, id));
  await client.waitForEvent("session.updated");
  return client;
}

const toolUseScript: MockStep[][] = [
  [
    { type: "tool", name: "Bash", input: { command: "echo hi" } },
    { type: "finish", reason: "tool_use" },
  ],
];

describe("provider failure", () => {
  it("maps a stream error to turn.error and keeps the session usable", async () => {
    const started = await startApp({
      scripts: [
        [
          { type: "text", chunks: ["partial answer"] },
          { type: "error", detail: "upstream exploded", kind: "rate_limit" },
        ],
        ...textScript("recovered after the failure"),
      ],
    });
    try {
      const id = await createMockSession(started.app);
      const client = await openStream(started, id);
      try {
        const submitted = await submit(started, id, "please fail");
        expect(submitted.status).toBe(202);

        const error = await client.waitForEvent("turn.error");
        expect((error.data as { stopReason: string }).stopReason).toBe("error");
        expect(client.find("turn.completed")).toBeUndefined();

        await waitFor(
          async () => (await detail(started, id)).busy,
          (busy) => busy === false,
          10_000,
          "session to settle after the error",
        );

        // The aborted controller must not poison later turns.
        const second = await submit(started, id, "try again");
        expect(second.status).toBe(202);
        await client.waitForEvent("turn.completed");
        const completed = client.messages.filter((m) => m.event === "turn.completed");
        expect(completed.length).toBe(1);
      } finally {
        client.close();
      }
    } finally {
      await stop(started);
    }
  });
});

describe("abort", () => {
  it("streams turn.aborted, then accepts a fresh turn", async () => {
    const started = await startApp({
      delayMs: 30,
      scripts: [[
        { type: "text", chunks: ["one ", "two ", "three ", "four ", "five"] },
        { type: "usage", inputTokens: 9, outputTokens: 5 },
        { type: "finish", reason: "stop" },
      ]],
    });
    try {
      const id = await createMockSession(started.app);
      const client = await openStream(started, id);
      try {
        expect((await submit(started, id, "long answer please")).status).toBe(202);
        await client.waitForEvent("message.delta");

        const aborted = await started.app.app.inject({
          method: "POST",
          url: `/api/sessions/${id}/abort`,
        });
        expect(aborted.statusCode).toBe(200);
        expect((aborted.json() as { aborted: boolean }).aborted).toBe(true);

        await client.waitForEvent("turn.aborted");
        expect(client.find("turn.completed")).toBeUndefined();

        await waitFor(
          async () => (await detail(started, id)).busy,
          (busy) => busy === false,
          10_000,
          "session to become idle after abort",
        );

        const second = await started.app.app.inject({
          method: "POST",
          url: `/api/sessions/${id}/abort`,
        });
        expect((second.json() as { aborted: boolean }).aborted).toBe(false);

        // A cancelled turn disposes the loop; the next submission rebuilds it.
        expect((await submit(started, id, "start over")).status).toBe(202);
        await client.waitForEvent("turn.completed");
        expect(client.messages.filter((m) => m.event === "turn.aborted")).toHaveLength(1);
      } finally {
        client.close();
      }
    } finally {
      await stop(started);
    }
  });
});

describe("busy guards", () => {
  it("queues a second message and refuses a workspace switch while a turn is running", async () => {
    const started = await startApp({
      delayMs: 40,
      scripts: [[
        { type: "text", chunks: ["slow", "er", "still", "going", "now"] },
        { type: "usage", inputTokens: 5, outputTokens: 5 },
        { type: "finish", reason: "stop" },
      ]],
    });
    try {
      const id = await createMockSession(started.app);
      const first = await submit(started, id, "take your time");
      expect(first.status).toBe(202);

      const busy = await submit(started, id, "me too");
      expect(busy.status).toBe(202);
      expect(((await busy.json()) as { queued?: boolean }).queued).toBe(true);

      const elsewhere = makeWorkspace();
      const move = await started.app.app.inject({
        method: "PUT",
        url: "/api/workspace",
        payload: { path: elsewhere },
      });
      expect(move.statusCode).toBe(409);
      expect(errorCode(move.body)).toBe("workspace.busy");

      await waitFor(
        async () => (await detail(started, id)).busy,
        (done) => done === false,
        15_000,
        "turn to finish",
      );

      const after = await started.app.app.inject({
        method: "PUT",
        url: "/api/workspace",
        payload: { path: elsewhere },
      });
      expect(after.statusCode).toBe(200);
      expect((after.json() as { path: string }).path).toBe(elsewhere);
    } finally {
      await stop(started);
    }
  });
});

describe("permission suspension", () => {
  it("pauses for approval, resumes the tool call, and refuses a stale request id", async () => {
    const started = await startApp({
      scripts: [
        ...toolUseScript,
        ...textScript("The command printed hi."),
      ],
    });
    try {
      const id = await createMockSession(started.app);
      const client = await openStream(started, id);
      try {
        expect((await submit(started, id, "run echo hi")).status).toBe(202);

        const requested = await client.waitForEvent("permission.requested");
        const request = requested.data as {
          requestId: string;
          toolName: string;
          input: { command?: string };
          suggestedRule: string;
        };
        expect(request.toolName).toBe("Bash");
        expect(request.input.command).toBe("echo hi");
        expect(request.suggestedRule).toContain("Bash(");

        // A reconnect snapshot must advertise the same pending approval.
        const hydrated = await detail(started, id);
        const pending = hydrated.pendingApprovals as Array<{ requestId: string }>;
        expect(pending.some((p) => p.requestId === request.requestId)).toBe(true);
        expect(hydrated.busy).toBe(true);

        const resolved = await started.app.app.inject({
          method: "POST",
          url: `/api/permissions/${request.requestId}`,
          payload: { decision: "allow_once" },
        });
        expect(resolved.statusCode).toBe(200);
        expect((resolved.json() as { resolved: boolean }).resolved).toBe(true);

        const resolution = await client.waitForEvent("permission.resolved");
        expect(resolution.data).toMatchObject({
          requestId: request.requestId,
          decision: "allow_once",
          source: "user",
        });

        await client.waitForEvent("tool.running");
        const completed = await client.waitForEvent("tool.completed");
        expect((completed.data as { isError: boolean }).isError).toBe(false);
        await client.waitForEvent("turn.completed");

        const final = await detail(started, id);
        expect(final.busy).toBe(false);
        expect((final.pendingApprovals as unknown[]).length).toBe(0);
        expect((final.toolCalls as unknown[]).length).toBeGreaterThan(0);

        const stale = await started.app.app.inject({
          method: "POST",
          url: `/api/permissions/${request.requestId}`,
          payload: { decision: "allow_once" },
        });
        expect(stale.statusCode).toBe(404);
      } finally {
        client.close();
      }
    } finally {
      await stop(started);
    }
  });
});

describe("question suspension", () => {
  it("pauses AskUser, resolves it through REST, and folds the result into the turn", async () => {
    const started = await startApp({
      scripts: [
        [
          {
            type: "tool",
            name: "AskUser",
            input: { question: "Which environment?", options: ["dev", "prod"], multiple: false },
          },
          { type: "finish", reason: "tool_use" },
        ],
        ...textScript("Deploying to dev."),
      ],
    });
    try {
      const id = await createMockSession(started.app);
      const client = await openStream(started, id);
      try {
        expect((await submit(started, id, "deploy it")).status).toBe(202);

        const requested = await client.waitForEvent("question.requested");
        const question = requested.data as {
          questionId: string;
          question: { question: string; options: string[] };
        };
        expect(question.questionId).toMatch(/^q-/);
        expect(question.question.question).toBe("Which environment?");
        expect(question.question.options).toEqual(["dev", "prod"]);

        const hydrated = await detail(started, id);
        const pending = hydrated.pendingQuestions as Array<{ questionId: string }>;
        expect(pending.some((q) => q.questionId === question.questionId)).toBe(true);

        const resolved = await started.app.app.inject({
          method: "POST",
          url: `/api/questions/${question.questionId}`,
          payload: { answers: { choice: "dev" } },
        });
        expect(resolved.statusCode).toBe(200);
        expect((resolved.json() as { resolved: boolean }).resolved).toBe(true);

        // question.resolved is folded into session.updated by the translator.
        await waitFor(
          async () =>
            client.messages.filter(
              (m) => m.event === "session.updated"
                && (m.data as { kind?: string }).kind === "question.resolved",
            ).length,
          (n) => n > 0,
          10_000,
          "question.resolved",
        );

        await client.waitForEvent("turn.completed");
        const final = await detail(started, id);
        expect(final.busy).toBe(false);
        expect((final.pendingQuestions as unknown[]).length).toBe(0);

        const stale = await started.app.app.inject({
          method: "POST",
          url: `/api/questions/${question.questionId}`,
          payload: { answers: { choice: "dev" } },
        });
        expect(stale.statusCode).toBe(404);
      } finally {
        client.close();
      }
    } finally {
      await stop(started);
    }
  });
});

describe("redaction", () => {
  it("never leaks a vault secret into SSE frames or the replay log", async () => {
    const secret = "zz-unique-secret-value-4711";
    const started = await startApp({
      scripts: textScript(`Your token is ${secret} — keep it safe.`),
    });
    try {
      const written = await started.app.app.inject({
        method: "POST",
        url: "/api/vault/keys",
        payload: { keyId: "provider:redaction-test", secret },
      });
      expect(written.statusCode).toBe(201);
      expect(written.body).not.toContain(secret);

      const id = await createMockSession(started.app);
      const client = await openStream(started, id);
      try {
        expect((await submit(started, id, "print the token")).status).toBe(202);
        await client.waitForEvent("turn.completed");

        const delta = client.find("message.delta");
        expect(delta).toBeDefined();
        const text = (delta?.data as { text: string }).text;
        expect(text).toContain("[REDACTED]");
        expect(text).not.toContain(secret);

        const frames = JSON.stringify(client.messages);
        expect(frames).not.toContain(secret);

        const replay = started.app.ctx.store.listEventsAfter(id, 0);
        expect(replay.length).toBeGreaterThan(0);
        expect(JSON.stringify(replay)).not.toContain(secret);
      } finally {
        client.close();
      }
    } finally {
      await stop(started);
    }
  });
});
