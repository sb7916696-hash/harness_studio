/**
 * Phase 6 SSE suite (master §10.2): snapshot-then-live attach, full turn event
 * catalog, `Last-Event-ID` replay with monotonic ids, and connection hygiene.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import {
  SseClient,
  createMockSession,
  makeTestApp,
  textScript,
  waitFor,
  type TestApp,
} from "./helpers.js";

const app: TestApp = makeTestApp({
  scripts: [
    ...textScript("Streaming answer one."),
    ...textScript("Streaming answer two."),
  ],
});

let baseUrl = "";

beforeAll(async () => {
  await app.app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.app.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.app.close();
});

function eventsUrl(sessionId: string): string {
  return `${baseUrl}/api/sessions/${sessionId}/events`;
}

describe("SSE stream", () => {
  it("404s for an unknown session", async () => {
    const response = await fetch(eventsUrl("missing"));
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("sends a current-state snapshot before the live tail", async () => {
    const id = await createMockSession(app);
    const client = await SseClient.connect(eventsUrl(id));
    try {
      const snapshot = await client.waitForEvent("session.updated");
      const data = snapshot.data as { kind: string; session: { id: string } };
      expect(data.kind).toBe("snapshot");
      expect(data.session.id).toBe(id);

      await client.waitForEvent("todos.updated");
      await client.waitForEvent("usage.updated");
      expect(client.messages[0]?.event).toBe("session.updated");
    } finally {
      client.close();
    }
  });

  it("streams the full turn lifecycle with monotonic ids", async () => {
    const id = await createMockSession(app);
    const client = await SseClient.connect(eventsUrl(id));
    try {
      await client.waitForEvent("session.updated");

      const submitted = await fetch(`${baseUrl}/api/sessions/${id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Stream this turn." }),
      });
      expect(submitted.status).toBe(202);

      await client.waitForEvent("turn.started");
      await client.waitForEvent("message.started");
      await client.waitForEvent("message.delta");
      await client.waitForEvent("message.completed");
      await client.waitForEvent("usage.updated");
      await client.waitForEvent("turn.completed");

      // Snapshot frames share the attach-time boundary id; everything after it
      // must advance strictly. Overall the stream is never decreasing.
      const ids = client.messages.map((m) => m.id ?? 0);
      for (let i = 1; i < ids.length; i += 1) {
        expect(ids[i]!).toBeGreaterThanOrEqual(ids[i - 1]!);
      }
      const lifecycle = client.messages.filter((m) =>
        ["turn.started", "message.started", "message.delta", "message.completed", "turn.completed"].includes(m.event),
      );
      for (let i = 1; i < lifecycle.length; i += 1) {
        expect(lifecycle[i]!.id!).toBeGreaterThan(lifecycle[i - 1]!.id!);
      }
      const delta = client.find("message.delta")?.data as { delta?: string } | undefined;
      expect(JSON.stringify(delta)).toContain("Streaming");
    } finally {
      client.close();
    }
  });

  it("replays events after Last-Event-ID", async () => {
    const id = await createMockSession(app);

    // Snapshot frames carry the attach-time boundary id, which is 0 for a fresh
    // session. Use real durable events as anchors instead.
    const anchor = app.ctx.hub.publish(id, "todos.updated", { items: [] });
    expect(anchor).toBeGreaterThan(0);
    const expected = app.ctx.hub.publish(id, "usage.updated", {
      cumulative: { inputTokens: 2, outputTokens: 3 },
    });

    const replay = await SseClient.connect(eventsUrl(id), { "Last-Event-ID": String(anchor) });
    try {
      await waitFor(async () => replay.messages.length, (n) => n > 0, 5_000, "replayed events");
      const ids = replay.messages.map((m) => m.id ?? 0);
      expect(Math.min(...ids)).toBeGreaterThan(anchor);
      expect(ids).toContain(expected);
      // Replay means no snapshot events are injected.
      expect(replay.messages.some((m) => (m.data as { kind?: string }).kind === "snapshot")).toBe(false);
    } finally {
      replay.close();
    }
  });

  it("accepts ?lastEventId= as an alternative to the header", async () => {
    const id = await createMockSession(app);
    app.ctx.hub.publish(id, "todos.updated", { items: [{ id: "1", content: "x", status: "pending", priority: "low", seq: 1 }] });
    const firstId = app.ctx.hub.publish(id, "usage.updated", { cumulative: { inputTokens: 1, outputTokens: 1 } });

    const client = await SseClient.connect(`${eventsUrl(id)}?lastEventId=${firstId - 1}&_=1`);
    try {
      await waitFor(async () => client.messages.length, (n) => n > 0, 5_000, "query replay");
      const usage = await client.waitForEvent("usage.updated");
      expect(usage.id).toBe(firstId);
    } finally {
      client.close();
    }
  });
});
