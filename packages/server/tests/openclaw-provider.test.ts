/**
 * The Gateway as a model provider: the harness's REAL tool loop (AgentLoop) against the fake /v1/chat/completions
 * (tool_calls, then a role:"tool" result, then the final answer), plus the settings route and the router's model list.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentLoop, defineTool, textOut } from "@harness-studio/harness";
import type { ModelInfo } from "@harness-studio/providers";
import { OpenClawProviderAdapter, splitModelId } from "../src/openclaw/provider.js";
import { OpenClawService, type SecretVault } from "../src/openclaw/service.js";
import { makeTestApp, type TestApp } from "./helpers.js";
import { startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";

let gw: FakeGateway | null = null;
let app: TestApp | null = null;
afterEach(async () => {
  await gw?.close();
  gw = null;
  await app?.app.close();
  app = null;
});

function service(g: FakeGateway, patch: Record<string, unknown> = {}) {
  let doc: Record<string, unknown> = { openclaw: { enabled: true, useProvider: true, baseUrl: g.url, ...patch } };
  const vault: SecretVault = { read: async () => g.token, write: async () => 0, delete: async () => true };
  return new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault });
}

const MODEL: ModelInfo = { provider: "openai-compat", id: "openclaw/default#fake/backend-model", contextWindow: 128_000, maxOutputTokens: 0, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" };

describe("OpenClawProviderAdapter in the harness tool loop", () => {
  it("splits an agent target from the backend model", () => {
    expect(splitModelId("openclaw/default")).toEqual({ target: "openclaw/default" });
    expect(splitModelId("openclaw/default#anthropic/claude-x")).toEqual({ target: "openclaw/default", backend: "anthropic/claude-x" });
  });

  it("runs tool_calls -> harness executes the tool -> role:tool result -> final answer", async () => {
    gw = await startFakeGateway({ chatToolCall: { name: "Echo", args: { text: "hello gateway" } } });
    const adapter = new OpenClawProviderAdapter(service(gw));
    const executed: string[] = [];
    const echo = defineTool({
      name: "Echo",
      description: "Returns its text (harmless).",
      isReadOnly: true,
      parameters: z.object({ text: z.string() }),
      execute: async (input) => {
        const { text } = input as { text: string };
        executed.push(text);
        return textOut("echo:" + text);
      },
    });
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-loop-"));
    try {
      const loop = new AgentLoop({ provider: adapter, auth: { getSecret: async () => null }, model: MODEL, tools: [echo], systemPrompt: "You are a test.", workspaceRoot: workspace });
      const result = await loop.run("please echo");
      expect(result.stopReason).toBe("stop");
      expect(executed).toEqual(["hello gateway"]);
      const last = result.history.at(-1)!;
      expect(last.role).toBe("assistant");
      expect(JSON.stringify(last.blocks)).toContain("The tool said: echo:hello gateway");

      const chats = gw.requests.filter((r) => r.url === "/v1/chat/completions");
      expect(chats).toHaveLength(2);
      const [first, second] = chats.map((c) => c.body as { model: string; stream: boolean; tools: Array<{ type: string; function: { name: string } }>; messages: Array<Record<string, unknown>> });
      // The harness's tools go out as OpenAI function tools; the model is the agent target; the backend rides the header.
      expect(first!.model).toBe("openclaw/default");
      expect(first!.stream).toBe(true);
      expect(first!.tools.map((t) => t.function.name)).toEqual(["Echo"]);
      expect(chats[0]!.headers["x-openclaw-model"]).toBe("fake/backend-model");
      expect(chats[0]!.headers.authorization).toBe("Bearer " + gw.token);
      // Stateless by default: no session key, no `user` field.
      expect(chats[0]!.headers["x-openclaw-session-key"]).toBeUndefined();
      expect((first as unknown as Record<string, unknown>).user).toBeUndefined();
      // The follow-up carries the assistant tool call and a tool result with the matching id.
      const assistant = second!.messages.find((m) => m.role === "assistant" && m.tool_calls !== undefined) as { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> };
      expect(assistant.tool_calls[0]).toMatchObject({ id: "call_abc", function: { name: "Echo", arguments: JSON.stringify({ text: "hello gateway" }) } });
      const toolMsg = second!.messages.find((m) => m.role === "tool") as { tool_call_id: string; content: string };
      expect(toolMsg).toMatchObject({ tool_call_id: "call_abc", content: "echo:hello gateway" });
      expect(result.usage.inputTokens).toBeGreaterThan(0);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("refuses to run unless the user turned the provider on, and never calls the Gateway then", async () => {
    gw = await startFakeGateway();
    const adapter = new OpenClawProviderAdapter(service(gw, { useProvider: false }));
    const events = [];
    for await (const e of adapter.stream({ model: "openclaw/default", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "hi" }] }] }, { getSecret: async () => null }, new AbortController().signal)) events.push(e);
    expect(events[0]).toMatchObject({ type: "error" });
    expect(gw.requests).toHaveLength(0);
    expect(await adapter.listModels()).toEqual([]);
  });

  it("refuses a non-loopback address before sending the token", async () => {
    gw = await startFakeGateway();
    const adapter = new OpenClawProviderAdapter(service(gw, { baseUrl: "http://gateway.example.com:18789" }));
    const events = [];
    for await (const e of adapter.stream({ model: "openclaw/default", messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "hi" }] }] }, { getSecret: async () => null }, new AbortController().signal)) events.push(e);
    expect(events[0]).toMatchObject({ type: "error" });
    expect(JSON.stringify(events)).not.toContain(gw.token);
  });
});

describe("/api/openclaw and the router's model list", () => {
  it("is off by default, saves settings, keeps the token in the vault, and shows the Gateway as a provider only when on", async () => {
    gw = await startFakeGateway();
    app = makeTestApp();
    const get = async () => (await app!.app.inject({ method: "GET", url: "/api/openclaw" })).json() as { settings: Record<string, unknown>; status: Record<string, unknown> };
    const providers = async () => ((await app!.app.inject({ method: "GET", url: "/api/providers" })).json() as { providers: Array<{ id: string; status: string; models: Array<{ id: string }> }> }).providers;

    const initial = await get();
    expect(initial.settings).toMatchObject({ enabled: false, useBrain: false, useProvider: false, baseUrl: "http://127.0.0.1:18789" });
    expect(initial.status).toMatchObject({ tokenConfigured: false });
    expect((await providers()).some((p) => p.id === "openclaw")).toBe(false);

    // A remote address is refused (400), not saved.
    const bad = await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { baseUrl: "http://gateway.example.com:18789" } });
    expect(bad.statusCode).toBe(400);
    expect((await get()).settings.baseUrl).toBe("http://127.0.0.1:18789");

    const put = await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { enabled: true, useProvider: true, baseUrl: gw.url, token: gw.token, providerCost: "free" } });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain(gw.token);
    const after = await get();
    expect(after.settings).toMatchObject({ enabled: true, useProvider: true, useBrain: false, baseUrl: gw.url, providerCost: "free" });
    expect(after.status).toMatchObject({ tokenConfigured: true });
    expect(JSON.stringify(after)).not.toContain(gw.token);
    // The token is in the vault, not in the settings file.
    expect(await app.ctx.vault.read("provider:openclaw")).toBe(gw.token);
    expect(JSON.stringify(app.ctx.settings.read("user"))).not.toContain(gw.token);

    const row = (await providers()).find((p) => p.id === "openclaw");
    expect(row?.status).toBe("connected");
    expect(row?.models.map((m) => m.id)).toEqual(["openclaw", "openclaw/default"]);

    // The router offers the Gateway's agent targets as direct models (free here: the user said so).
    const ranked = await app.ctx.modelRouter.rank("medium", { conversation: true });
    expect(ranked.filter((c) => c.kind === "direct" && c.model.providerId === "openclaw").map((c) => c.key)).toEqual(expect.arrayContaining(["openclaw/openclaw/default"]));

    // Switching the provider off removes them again.
    await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { useProvider: false } });
    const off = (await app.app.inject({ method: "GET", url: "/api/providers" })).json() as { providers: Array<{ id: string; models: unknown[] }> };
    expect(off.providers.find((p) => p.id === "openclaw")?.models ?? []).toHaveLength(0);

    // Removing the token.
    await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { token: null } });
    expect(await app.ctx.vault.read("provider:openclaw")).toBeNull();
  });

  it("keeps Gateway models behind the paid switch unless the user marked them free", async () => {
    gw = await startFakeGateway();
    app = makeTestApp();
    await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { enabled: true, useProvider: true, baseUrl: gw.url, token: gw.token } });
    const ranked = await app.ctx.modelRouter.rank("medium", { conversation: true });
    expect(ranked.some((c) => c.kind === "direct" && c.model.providerId === "openclaw")).toBe(false);
    expect(app.ctx.modelRouter.describeRejections()).toMatch(/paid, and paid use is off/);
  });

  it("reports health, models and the decision-tool probe on POST /api/openclaw/check", async () => {
    gw = await startFakeGateway();
    app = makeTestApp();
    await app.app.inject({ method: "PUT", url: "/api/openclaw", payload: { enabled: true, useBrain: true, useProvider: true, baseUrl: gw.url, token: gw.token } });
    const res = (await app.app.inject({ method: "POST", url: "/api/openclaw/check" })).json() as { status: { health: { ok: boolean }; pluginReachable: boolean; models: string[]; lastError: unknown } };
    expect(res.status.health.ok).toBe(true);
    expect(res.status.pluginReachable).toBe(true);
    expect(res.status.models).toContain("openclaw/default");
    expect(JSON.stringify(res)).not.toContain(gw.token);
  });
});
