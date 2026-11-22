/**
 * Unit coverage for the two pure-ish adapters under `hub/`:
 *  - `SseTranslator` maps engine events to the Section 11 wire catalog.
 *  - `SseHub` assigns ids, persists, redacts, replays, and resyncs.
 */
import { describe, expect, it } from "vitest";
import type { HarnessRuntimeEvent } from "@harness-studio/harness";
import { SseTranslator } from "../src/hub/translator.js";
import { SseHub, type SnapshotEvent } from "../src/hub/hub.js";
import { Redactor } from "../src/vault/redactor.js";
import type { SessionStore } from "@harness-studio/harness";

const turnEvent = (stopReason: string): HarnessRuntimeEvent => ({
  type: "turn.completed",
  turnIndex: 1,
  stopReason,
  usage: { inputTokens: 3, outputTokens: 2 },
} as unknown as HarnessRuntimeEvent);

describe("SseTranslator", () => {
  it("synthesizes message.started before the first delta and closes on turn end", () => {
    const translator = new SseTranslator("s1");
    const first = translator.translate({
      type: "message.delta",
      text: "Hel",
    } as unknown as HarnessRuntimeEvent);
    expect(first.map((e) => e.event)).toEqual(["message.started", "message.delta"]);

    const second = translator.translate({
      type: "message.delta",
      text: "lo",
    } as unknown as HarnessRuntimeEvent);
    expect(second.map((e) => e.event)).toEqual(["message.delta"]);

    const end = translator.translate(turnEvent("stop"));
    expect(end.map((e) => e.event)).toEqual(["message.completed", "turn.completed"]);
    expect(translator.hasOpenMessage()).toBe(false);
  });

  it("deduplicates the engine's double tool_call.started", () => {
    const translator = new SseTranslator("s1");
    const event = {
      type: "tool_call.started",
      toolUseId: "tu1",
      toolName: "Read",
    } as unknown as HarnessRuntimeEvent;
    expect(translator.translate(event)).toHaveLength(1);
    expect(translator.translate(event)).toHaveLength(0);

    const ready = translator.translate({
      type: "tool_call.ready",
      toolUseId: "tu1",
      toolName: "Read",
      args: { path: "a.ts" },
    } as unknown as HarnessRuntimeEvent);
    expect(ready[0]?.event).toBe("tool.running");
    // A repeated ready must not duplicate the running card.
    expect(
      translator.translate({
        type: "tool_call.ready",
        toolUseId: "tu1",
        toolName: "Read",
        args: { path: "a.ts" },
      } as unknown as HarnessRuntimeEvent),
    ).toHaveLength(0);
  });

  it("maps terminal stop reasons to aborted/error/completed", () => {
    expect(new SseTranslator("s").translate(turnEvent("cancelled"))[0]?.event).toBe("turn.aborted");
    expect(new SseTranslator("s").translate(turnEvent("error"))[0]?.event).toBe("turn.error");
    expect(new SseTranslator("s").translate(turnEvent("max_turns"))[0]?.data).toMatchObject({
      status: "max_turns",
    });
  });

  it("folds suspension resolutions into session.updated", () => {
    const translator = new SseTranslator("s");
    const question = translator.translate({
      type: "question.resolved",
      questionId: "q1",
    } as unknown as HarnessRuntimeEvent)[0];
    expect(question?.event).toBe("session.updated");
    expect(question?.data).toMatchObject({ kind: "question.resolved", questionId: "q1" });

    const plan = translator.translate({
      type: "plan.resolved",
      requestId: "p1",
      kind: "approve",
    } as unknown as HarnessRuntimeEvent)[0];
    expect(plan?.data).toMatchObject({ kind: "plan.resolved", verdict: "approve" });

    const mode = translator.translate({
      type: "mode.changed",
      mode: "plan",
    } as unknown as HarnessRuntimeEvent)[0];
    expect(mode?.data).toMatchObject({ kind: "mode.changed", mode: "plan" });
  });

  it("wraps nested subagent events with their parent tool call id", () => {
    const translator = new SseTranslator("s");
    const events = translator.translate({
      type: "subagent.event",
      parentToolCallId: "tu-parent",
      childEvent: { type: "message.delta", text: "child" },
    } as unknown as HarnessRuntimeEvent);
    expect(events.map((e) => e.event)).toEqual(["subagent.event", "subagent.event"]);
    expect(events[0]?.data).toMatchObject({ parentToolCallId: "tu-parent", event: "message.started" });
    expect(events[1]?.data).toMatchObject({ parentToolCallId: "tu-parent", event: "message.delta" });
  });

  it("passes permissions, todos, checkpoints and compaction straight through", () => {
    const translator = new SseTranslator("s");
    const requested = translator.translate({
      type: "permission.requested",
      request: { requestId: "r1", toolName: "Bash" },
    } as unknown as HarnessRuntimeEvent)[0];
    expect(requested?.event).toBe("permission.requested");
    expect(requested?.data).toMatchObject({ requestId: "r1" });

    expect(
      translator.translate({ type: "todos.updated", items: [] } as unknown as HarnessRuntimeEvent)[0]?.event,
    ).toBe("todos.updated");
    expect(
      translator.translate({
        type: "checkpoint.created",
        ckptId: "c1",
        turnId: "t1",
        file: "a.ts",
      } as unknown as HarnessRuntimeEvent)[0]?.event,
    ).toBe("checkpoint.created");
    expect(
      translator.translate({
        type: "compaction.completed",
        beforeTokens: 10,
        afterTokens: 4,
        summaryMessageId: "m1",
        droppedMessages: 2,
        retainedMessages: 1,
      } as unknown as HarnessRuntimeEvent)[0]?.event,
    ).toBe("compaction.completed");
  });
});

interface FakeRow {
  id: number;
  event_type: string;
  payload_json: string;
  created_at: number;
}

/** Only the surface SseHub touches; the cast keeps the test honest. */
function fakeStore(rows: FakeRow[], latest = rows.at(-1)?.id ?? 0): SessionStore {
  return {
    appendEvent(_sessionId: string, id: number, eventType: string, payloadJson: string) {
      rows.push({ id, event_type: eventType, payload_json: payloadJson, created_at: Date.now() });
    },
    latestEventId: () => latest,
    oldestEventId: () => (rows.length === 0 ? null : Math.min(...rows.map((r) => r.id))),
    listEventsAfter(_sessionId: string, afterId: number, limit = 1000) {
      return rows.filter((r) => r.id > afterId).slice(0, limit);
    },
  } as unknown as SessionStore;
}

function collect(hub: SseHub, sessionId: string, opts: Parameters<SseHub["attach"]>[2] = {}): Promise<{
  events: Array<{ event: string; data: unknown; id: number }>;
  detach: () => void;
}> {
  const events: Array<{ event: string; data: unknown; id: number }> = [];
  return hub.attach(sessionId, { send: (event, data, id) => events.push({ event, data, id }) }, opts)
    .then((detach) => ({ events, detach }));
}

describe("SseHub", () => {
  it("persists, redacts and replays events", async () => {
    const rows: FakeRow[] = [];
    const hub = new SseHub({ store: fakeStore(rows), heartbeatMs: 0, redactor: new Redactor() });

    const id = hub.publish("s1", "message.delta", { text: "key sk-ant-abcdefghijklmnopqrstuvwxyz" });
    expect(id).toBe(1);
    expect(rows[0]?.payload_json ?? "").not.toContain("abcdefghijklmnopqrstuvwxyz");

    const { events, detach } = await collect(hub, "s1", { lastEventId: 0 });
    expect(events.map((e) => e.event)).toEqual(["message.delta"]);
    expect(events[0]?.id).toBe(1);
    detach();
    hub.shutdown();
  });

  it("emits resync when the requested id predates the durable log", async () => {
    const rows: FakeRow[] = [
      { id: 5, event_type: "old", payload_json: "{}", created_at: 1 },
      { id: 6, event_type: "newer", payload_json: "{}", created_at: 2 },
    ];
    const hub = new SseHub({ store: fakeStore(rows, 6), heartbeatMs: 0 });
    const { events, detach } = await collect(hub, "s1", { lastEventId: 1 });
    expect(events[0]?.event).toBe("resync");
    expect(events[0]?.data).toMatchObject({ reason: "replay_gap", oldestEventId: 5 });
    detach();
    hub.shutdown();
  });

  it("flushes events published during the snapshot handshake after it", async () => {
    const rows: FakeRow[] = [];
    const hub = new SseHub({ store: fakeStore(rows), heartbeatMs: 0 });
    const snapshot: SnapshotEvent[] = [{ event: "session.updated", data: { kind: "snapshot" } }];

    const attached = collect(hub, "s1", {
      snapshot: async () => {
        // A turn starts while the snapshot is being built.
        hub.publish("s1", "turn.started", { turnIndex: 1 });
        return snapshot;
      },
    });
    const { events, detach } = await attached;
    expect(events.map((e) => e.event)).toEqual(["session.updated", "turn.started"]);
    expect(events[0]?.id).toBeLessThan(events[1]?.id ?? 0);
    detach();
    hub.shutdown();
  });

  it("fans out to every subscriber and stops after detach", async () => {
    const hub = new SseHub({ store: fakeStore([]), heartbeatMs: 0 });
    const a = await collect(hub, "s1");
    const b = await collect(hub, "s1");
    hub.publish("s1", "todos.updated", { items: [] });
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);

    a.detach();
    hub.publish("s1", "todos.updated", { items: [] });
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(2);
    b.detach();
    hub.shutdown();
  });
});
