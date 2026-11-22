/**
 * Phase 6 contract: the `POST /api/sessions/:id/revert` happy path.
 *
 * Kept in its own app because it needs a real mutating turn (Read → Write) to
 * produce a checkpoint; sharing the main contract app would disturb its
 * FIFO MockProvider scripts.
 */
import { afterAll, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { MockStep } from "@harness-studio/providers";
import { createMockSession, makeTestApp, waitFor, type TestApp } from "./helpers.js";

const app: TestApp = makeTestApp();

afterAll(async () => {
  await app.app.close();
});

const scripts: MockStep[][] = [
  [
    { type: "tool", name: "Read", input: { file_path: "src/alpha.ts" } },
    { type: "finish", reason: "tool_use" },
  ],
  [
    { type: "tool", name: "Write", input: { file_path: "src/alpha.ts", content: "export const alpha = 0;\n" } },
    { type: "finish", reason: "tool_use" },
  ],
  [
    { type: "text", chunks: ["Replaced alpha."] },
    { type: "finish", reason: "stop" },
  ],
];

it("restores the pre-turn file bytes and records the revert", async () => {
  app.registerProvider(scripts);
  const id = await createMockSession(app, { mode: "bypass" });

  const target = path.join(app.workspace, "src", "alpha.ts");
  const original = fs.readFileSync(target, "utf-8");

  const submitted = await app.app.inject({
    method: "POST",
    url: `/api/sessions/${id}/messages`,
    payload: { content: "Rewrite alpha." },
  });
  expect(submitted.statusCode).toBe(202);

  await waitFor(
    async () => (await app.app.inject({ method: "GET", url: `/api/sessions/${id}` })).json() as {
      busy: boolean;
      checkpoints: Array<{ ckptId: string; files: number }>;
    },
    (detail) => detail.busy === false && detail.checkpoints.length > 0,
    15_000,
    "turn to finish and record a checkpoint",
  );
  expect(fs.readFileSync(target, "utf-8")).toContain("alpha = 0");

  const detail = (await app.app.inject({ method: "GET", url: `/api/sessions/${id}` })).json() as {
    checkpoints: Array<{ ckptId: string; files: number }>;
  };
  const checkpoint = detail.checkpoints[0]!;
  expect(checkpoint.files).toBeGreaterThan(0);

  const reverted = await app.app.inject({
    method: "POST",
    url: `/api/sessions/${id}/revert`,
    payload: { checkpointId: checkpoint.ckptId },
  });
  expect(reverted.statusCode).toBe(200);
  const body = reverted.json() as { restored: string[]; deleted: string[] };
  expect(body.restored.length).toBeGreaterThan(0);
  expect(Array.isArray(body.deleted)).toBe(true);

  expect(fs.readFileSync(target, "utf-8")).toBe(original);

  // The revert is announced on the durable log so reconnecting UIs converge.
  const events = app.ctx.store.listEventsAfter(id, 0);
  expect(
    events.some((e) => {
      if (e.event_type !== "session.updated") return false;
      const payload = JSON.parse(e.payload_json) as { kind?: string };
      return payload.kind === "reverted";
    }),
  ).toBe(true);
});
