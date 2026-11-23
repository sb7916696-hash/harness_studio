/** Applications, providers and models tracked separately (inventory/exposure.ts): selectable only when the app really supports it, nothing invented. */
import { describe, expect, it } from "vitest";
import { buildExposure, nameParts, type ExposureInputs } from "../src/inventory/exposure.js";
import type { AppProfile, InventoryReport } from "../src/inventory/types.js";

const profile = (over: Partial<AppProfile>): AppProfile => ({ appId: "a", appName: "A", installed: true, path: "C:\\a.exe", version: "1.0", providers: [], models: [], modelCount: 0, effortLevels: [], effortSource: null, defaultModel: null, defaultEffort: null, read: [], warnings: [], ...over });
const report = (over: Partial<InventoryReport> = {}): InventoryReport => ({ generatedAt: 0, durationMs: 0, partial: false, machine: {} as never, runtimes: [], models: [], apps: [], summary: {} as never, warnings: [], bounds: {} as never, ...over });
const scan = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, kind: "cli", path: null, reasonCode: "READY_NOT_TESTED", status: "ready", transport: "CLI-ACP", connectability: "CONNECTABLE" as const, connectabilityNote: "", ...over });
const input = (over: Partial<ExposureInputs>): ExposureInputs => ({ report: report(), scan: [], pool: [], desktop: [], providers: [], resting: [], now: 1000, ...over });

describe("applications, providers and models are separate", () => {
  it("the same model id listed by two apps is two rows; providers are their own records", () => {
    const e = buildExposure(input({
      scan: [scan("a"), scan("b")],
      report: report({ apps: [profile({ appId: "a", providers: ["openrouter"], models: [{ id: "m/one", provider: "openrouter", source: "cli" }] }), profile({ appId: "b", providers: ["openrouter"], models: [{ id: "m/one", provider: "openrouter", source: "config" }] })] }),
      selection: () => ({ supported: true, basis: "help lists a model option" }),
    }));
    expect(e.models.map((m) => m.application)).toEqual(["a", "b"]);
    expect(e.applications.map((a) => a.appId)).toEqual(["a", "b"]);
    expect(e.providers).toEqual([expect.objectContaining({ providerId: "openrouter", kind: "app-provider", exposedBy: ["a", "b"] })]);
  });

  it("a model is selectable only when the app supports selection and lists it usable", () => {
    const e = buildExposure(input({
      scan: [scan("sel"), scan("fixed"), scan("dead", { connectability: "UNCONNECTABLE", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE" })],
      report: report({ apps: [profile({ appId: "sel", models: [{ id: "good", provider: null, source: "cli" }, { id: "bad", provider: null, source: "cli" }] }), profile({ appId: "fixed", models: [{ id: "x", provider: null, source: "cache" }] }), profile({ appId: "dead", models: [{ id: "y", provider: null, source: "config" }] })] }),
      pool: [{ agentId: "sel", modelId: "bad", label: "bad", access: "free", contextWindow: null, tools: null, reasoning: null, gone: false, state: "failed", reason: "model not found" }],
      selection: (id) => (id === "fixed" ? { supported: false, basis: "its help documents no model option" } : { supported: true, basis: "its help documents a model option" }),
    }));
    const by = (app: string, id: string) => e.models.find((m) => m.application === app && m.modelId === id)!;
    expect(by("sel", "good")).toMatchObject({ selectable: true, availability: "available", connectionMethod: "CLI-ACP" });
    expect(by("sel", "bad")).toMatchObject({ selectable: false, usable: false, availability: "unavailable" });
    expect(by("sel", "bad").selectableBasis).toMatch(/failed/);
    expect(by("fixed", "x")).toMatchObject({ selectable: false });
    expect(by("fixed", "x").selectableBasis).toMatch(/no model option/);
    expect(by("dead", "y")).toMatchObject({ selectable: false, availability: "unavailable" });
    expect(e.summary.unconnectable).toBe(1);
  });

  it("invents nothing: unknown facts stay null or empty, and only listed models appear", () => {
    const e = buildExposure(input({ scan: [scan("a")], report: report({ apps: [profile({ appId: "a", models: [{ id: "opaque-id", provider: null, source: "cli" }] })] }) }));
    expect(e.models).toHaveLength(1);
    expect(e.models[0]).toMatchObject({ provider: null, version: null, variant: null, reasoningLevels: [], contextWindow: null, outputLimit: null, toolCalling: null, coding: null, browser: null, quota: null, rateLimit: null });
  });

  it("reads reasoning levels, context, tool calling and coding from where they were reported", () => {
    const e = buildExposure(input({
      scan: [scan("a")], codingAgents: new Set(["a"]),
      report: report({ apps: [profile({ appId: "a", effortLevels: ["low", "high"], models: [{ id: "m1", provider: "p", source: "cache", efforts: ["low", "medium", "high"], contextWindow: 200000 }, { id: "m2", provider: "p", source: "cache" }] })] }),
      pool: [{ agentId: "a", modelId: "m1", label: "m1", access: "paid", contextWindow: 100, tools: true, reasoning: true, gone: false, state: "tested", reason: "" }],
      capabilities: () => ({ files: false, terminal: false, web: true, images: false, structuredTools: false, maxInputChars: null, persistentChat: false, source: "help" }),
    }));
    const m1 = e.models.find((m) => m.modelId === "m1")!;
    expect(m1).toMatchObject({ reasoningLevels: ["low", "medium", "high"], contextWindow: 200000, toolCalling: true, coding: true, browser: true, access: "paid", sources: ["app cache", "model pool"] });
    expect(e.models.find((m) => m.modelId === "m2")!.reasoningLevels).toEqual(["low", "high"]);
  });

  it("quota, rate limit and sign-in come only from the router's real resting list", () => {
    const e = buildExposure(input({
      scan: [scan("a"), scan("b")],
      report: report({ apps: [profile({ appId: "a", models: [{ id: "m", provider: "p", source: "cli" }] }), profile({ appId: "b", models: [{ id: "m", provider: null, source: "cli" }] })] }),
      resting: [{ key: "a/m", until: 5000, reason: "daily limit", state: "QUOTA_EXHAUSTED" }, { key: "b/*", until: 5000, reason: "slow down", state: "RATE_LIMITED" }, { key: "c/*", until: 1, reason: "expired", state: "AUTH" }],
    }));
    expect(e.models.find((m) => m.application === "a")).toMatchObject({ quota: { state: "QUOTA_EXHAUSTED", scope: "model" }, availability: "resting", rateLimit: null });
    expect(e.models.find((m) => m.application === "b")).toMatchObject({ quota: { state: "RATE_LIMITED", scope: "app" }, rateLimit: { reason: "slow down" } });
  });

  it("local inference servers are applications and providers; their models are selectable by id", () => {
    const e = buildExposure(input({
      report: report({
        runtimes: [{ id: "llamacpp", name: "llama.cpp server", url: "http://127.0.0.1:8080", running: true, modelCount: 1 }, { id: "ollama", name: "Ollama", url: "http://127.0.0.1:11434", running: false, modelCount: 0, error: "fetch failed" }],
        models: [{ id: "llamacpp/qwen-coder", modelId: "qwen-coder", name: "qwen-coder", source: "local-runtime", alsoSeen: [], owner: "llamacpp", ownerName: "llama.cpp", provider: null, location: "http://127.0.0.1:8080", diskPath: null, blobId: null, sizeBytes: null, format: null, quantization: null, parameterSize: null, contextWindow: 32768, toolCalling: null, vision: null, reasoning: null, purpose: "chat", local: true, access: "ready", accessNote: "", fitsThisMachine: "unknown", fitNote: "" }],
      }),
    }));
    expect(e.models).toEqual([expect.objectContaining({ application: "llamacpp", provider: "llamacpp", contextWindow: 32768, selectable: true, connectionMethod: "LOCAL-HTTP", providerAuth: "none-needed" })]);
    expect(e.providers.find((p) => p.providerId === "ollama")).toMatchObject({ reachable: false, configured: false });
    expect(e.applications.find((a) => a.appId === "ollama")).toMatchObject({ connectability: "UNCONNECTABLE", connectionMethod: null });
  });

  it("configured providers expose only the models their settings declare, through the direct API", () => {
    const e = buildExposure(input({
      providers: [
        { id: "deepseek", name: "DeepSeek", configured: true, keyless: false, baseUrl: "https://x", models: [{ id: "deepseek-chat", contextWindow: 64000, outputLimit: 8000, tools: true, reasoning: false }] },
        { id: "groq", name: "Groq", configured: false, keyless: false, baseUrl: null, models: [{ id: "never-shown", contextWindow: null, outputLimit: null, tools: null, reasoning: null }] },
      ],
    }));
    expect(e.models).toEqual([expect.objectContaining({ application: "direct-api", provider: "deepseek", outputLimit: 8000, providerAuth: "key-in-vault", selectable: true, connectionMethod: "OFFICIAL-API" })]);
    expect(e.providers.find((p) => p.providerId === "groq")).toMatchObject({ configured: false, auth: "needs-key", modelCount: 1, exposedBy: [] });
  });

  it("a desktop app's picker models are selectable only when a picker was found", () => {
    const d = (hasModelPicker: boolean) => buildExposure(input({
      scan: [scan("chat", { kind: "gui", transport: "ASSISTED", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", connectability: "NEEDS_CONSENT" })],
      desktop: [{ id: "chat", name: "chat", installed: true, connectability: "CONNECTED", inspection: null, hasModelPicker, models: [{ id: "Smart", label: "Smart", usable: true }, { id: "Pro", label: "Pro", usable: false }], ready: true }],
      selection: () => (hasModelPicker ? { supported: true, basis: "a model picker was found on its window" } : { supported: false, basis: "no model picker" }),
    }));
    expect(d(true).models.map((m) => [m.modelId, m.selectable, m.connectionMethod])).toEqual([["Pro", false, "DESKTOP"], ["Smart", true, "DESKTOP"]]);
    expect(d(false).models.every((m) => !m.selectable)).toBe(true);
  });
});

describe("nameParts", () => {
  it("reads only what the id spells out", () => {
    expect(nameParts("claude-opus-4-20250514")).toEqual({ version: "20250514", variant: null });
    expect(nameParts("llama3:8b-instruct")).toMatchObject({ variant: "8b-instruct" });
    expect(nameParts("google/gemini-2.5-flash-preview")).toMatchObject({ variant: "preview" });
    expect(nameParts("opaque")).toEqual({ version: null, variant: null });
    expect(nameParts("foo-v2.1")).toMatchObject({ version: "2.1" });
  });
});
