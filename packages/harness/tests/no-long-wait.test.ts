/** A provider that keeps failing is reported within a minute; in the middle of a job a short, stated limit is still waited for. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ModelInfo, ProviderAdapter, ProviderError, ProviderEvent } from "@harness-studio/providers";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { writeTool } from "../src/tools/write.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-wait-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const model: ModelInfo = { provider: "mock" as ModelInfo["provider"], id: "m", contextWindow: 100_000, maxOutputTokens: 1000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" };
function run(steps: ProviderEvent[][]) {
  const retries: number[] = [];
  let calls = 0;
  const provider = {
    id: "mock", displayName: "Mock", capabilities: { vision: false, thinking: false, tools: true, batch: false },
    listModels: async () => [model], testConnection: async () => ({ ok: true, latencyMs: 0 }),
    async *stream() { yield* steps[Math.min(calls++, steps.length - 1)]!; },
  } as unknown as ProviderAdapter;
  const loop = new AgentLoop({
    provider, auth: { getSecret: async () => null }, model, tools: [writeTool], systemPrompt: "s", workspaceRoot: dir, mode: "bypass",
    permissions: new PermissionEngine({ workspaceRoot: dir, mode: "bypass", sessionId: "s" }),
    onEvent: (e) => { if (e.type === "provider.retry") { retries.push(e.delayMs); loop.abort(); } },
  });
  return { result: loop.run("make a.txt"), retries, calls: () => calls };
}
const failed = (error: ProviderError): ProviderEvent[] => [{ type: "error", error }];
const limit = failed({ kind: "rate_limit", status: 429, detail: "slow down", retryAfterMs: 60_000 });

it("tells the user at once when the wait would be a minute and nothing was done yet", async () => {
  const { result, retries, calls } = run([limit]);
  expect((await result).stopReason).toBe("error");
  expect(retries).toEqual([]);
  expect(calls()).toBe(1);
});

it("does not ask again for an account without credits", async () => {
  const { result, calls } = run([failed({ kind: "payment_required", status: 402, detail: "Insufficient Balance" })]);
  expect((await result).error).toContain("Insufficient credits on Mock");
  expect(calls()).toBe(1);
});

it("waits for a stated limit in the middle of a job", async () => {
  const work: ProviderEvent[] = [{ type: "tool-call", id: "1", name: "Write", argsDelta: '{"file_path":"a.txt","content":"hi"}' }, { type: "finish", reason: "tool_use" }];
  const { result, retries } = run([work, limit]);
  await result;
  expect(retries).toEqual([60_000]);
});
