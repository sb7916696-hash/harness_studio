/**
 * A long answer must show that it is arriving: otherwise the user sees nothing and the stall guard takes a working agent for a
 * hung one. Stand-in agents only (no real CLI, no model).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { acpBrainStream, closeAllBrains, useAcpCommand, useAcpProgressInterval } from "../src/router/acp-brain.js";
import { askOpenCode, openCodeServerStream, type OpenCodeReply } from "../src/router/opencode-server.js";
import { withStallGuard } from "../src/router/stall-guard.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");
useAcpCommand(async () => ({ file: process.execPath, args: [fixture], shell: false }));
afterAll(async () => {
  useAcpProgressInterval(10_000);
  await closeAllBrains();
});

const req = (text: string): HarnessModelRequest => ({ model: "m", system: "", tools: [], messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text }] }] });

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}
const thinking = (events: ProviderEvent[]) => events.filter((e) => e.type === "thinking-delta").map((e) => (e as { text: string }).text).join("");

describe("progress while a long answer arrives", () => {
  it("over ACP: says how much has arrived, so a stall limit shorter than the whole answer does not stop it", async () => {
    useAcpProgressInterval(200);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-slow-"));
    // A first call starts the session, so the stall limit measures the answer, not the start of the process.
    await collect(acpBrainStream("slow-chat", "fake", null, req("SLOW REPLY"), cwd, new AbortController().signal));
    // The same chat's next step: only the new message goes to the live session.
    const next = req("SLOW REPLY");
    next.messages.push({ id: "u2", role: "user", blocks: [{ kind: "text", text: "SLOW REPLY" }] });
    const events = await collect(withStallGuard((signal) => acpBrainStream("slow-chat", "fake", null, next, cwd, signal), new AbortController().signal, 700));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(thinking(events)).toMatch(/fake: working, \d+ characters of output so far/);
    expect(events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text).join("")).toContain("piece 7.");
  }, 60_000);

  const reply: OpenCodeReply = { modelId: "m", providerId: "opencode", text: "done", structured: null, tokens: null, error: null, messageId: "x" };

  it("over OpenCode's server: says how much has arrived while it polls", async () => {
    const ask = async (o: { onProgress?: (chars: number) => void }) => {
      for (let i = 1; i <= 5; i++) {
        o.onProgress?.(i * 100);
        await new Promise((r) => setTimeout(r, 60));
      }
      return reply;
    };
    const events = await collect(openCodeServerStream("m", req("x"), os.tmpdir(), new AbortController().signal, false, ask, 50));
    expect(thinking(events)).toMatch(/opencode: working, \d+ characters of output so far/);
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" });
  });

  it("over OpenCode's server: a prompt it accepts and never starts is given up at once, not after the whole time limit", async () => {
    // A stand-in server: it takes the prompt, then holds only the user message and lists no busy session (seen live).
    const server = http.createServer((q, s) => {
      const url = q.url ?? "";
      const body = url.startsWith("/experimental/tool/ids") ? [] : url.startsWith("/session/status") ? {} : /\/session\/s1\/message/.test(url) ? [{ info: { role: "user" }, parts: [] }] : { id: "s1" };
      s.writeHead(200, { "content-type": "application/json" });
      s.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const started = Date.now();
    const answer = await askOpenCode({ modelId: "openrouter/x:free", system: "", text: "hi", directory: os.tmpdir(), structured: false, signal: new AbortController().signal, base: "http://127.0.0.1:" + (server.address() as AddressInfo).port, pollMs: 20, idleMs: 150, timeoutMs: 20_000 });
    server.closeAllConnections();
    server.close();
    expect(answer.error?.name).toBe("NoStart");
    expect(answer.error?.message).toContain("started no answer");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("over OpenCode's server: a call that produces nothing new stays silent, so a hung one is still stopped", async () => {
    const ask = async (o: { signal: AbortSignal }) => {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 2_000);
        o.signal.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
      });
      return reply;
    };
    const events = await collect(withStallGuard((signal) => openCodeServerStream("m", req("x"), os.tmpdir(), signal, false, ask, 50), new AbortController().signal, 300));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error" });
  });
});
