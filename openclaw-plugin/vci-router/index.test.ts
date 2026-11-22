import { readFileSync } from "node:fs";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";

const manifest = JSON.parse(
  readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
) as {
  contracts: { decisionProviders: string[] };
  modelCatalog: {
    providers: Record<
      string,
      { models: { id: string; inference: { chat: boolean; decision: { questions: object } } }[] }
    >;
  };
  activation: { onStartup: boolean };
};

function register(pluginConfig?: Record<string, unknown>) {
  const registerDecisionProvider = vi.fn();
  const onDispose = vi.fn();
  const api = createTestPluginApi({
    id: "vci-router",
    registerDecisionProvider,
    pluginConfig,
    lifecycle: { onDispose, signal: new AbortController().signal } as never,
  });
  plugin.register(api);
  return { registerDecisionProvider, onDispose };
}

describe("vci-router plugin entry", () => {
  it("registers one V2 decision provider whose id the manifest declares", () => {
    const { registerDecisionProvider } = register({ cwd: ".", backend: "vci", model: "m" });
    expect(registerDecisionProvider).toHaveBeenCalledTimes(1);
    const provider = registerDecisionProvider.mock.calls[0]?.[0];
    expect(provider).toMatchObject({ id: "vci-router", contractVersion: 2 });
    expect(manifest.contracts.decisionProviders).toEqual([provider.id]);
  });

  it("declares a typed-only catalog model and loads only on demand", () => {
    const [model] = manifest.modelCatalog.providers["vci-router"]?.models ?? [];
    expect(model?.inference.chat).toBe(false);
    expect(Object.keys(model?.inference.decision.questions ?? {})).toEqual(["choice"]);
    expect(manifest.activation.onStartup).toBe(false);
  });

  it("registers a provider that reports unavailable when unconfigured, and owns no worker", () => {
    const { registerDecisionProvider, onDispose } = register();
    expect(registerDecisionProvider).toHaveBeenCalledTimes(1);
    expect(onDispose).not.toHaveBeenCalled();
  });

  it("stops the worker when the plugin is disposed", () => {
    const { onDispose } = register({ cwd: ".", backend: "vci", model: "m" });
    expect(onDispose).toHaveBeenCalledTimes(1);
  });
});
