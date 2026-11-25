import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { appendFailure } from "./src/diagnostics.js";
import { ConfigSchema, resolveWorkerConfig } from "./src/config.js";
import { createVciProvider } from "./src/decisions.js";
import { VciWorkerClient } from "./src/worker-client.js";

export default definePluginEntry({
  id: "vci-router",
  name: "VCI Router",
  description: "Routing facts for coding requests from a replaceable local worker model",
  configSchema: { jsonSchema: { ...ConfigSchema } },
  register(api) {
    const config = resolveWorkerConfig(api.pluginConfig, api.resolvePath);
    // The worker process starts with the first request, never at registration or startup.
    const client = config
      ? new VciWorkerClient(config, (message) => api.logger.debug?.(message))
      : undefined;
    api.registerDecisionProvider(
      createVciProvider(client, {
        requestTimeoutMs: config?.requestTimeoutMs ?? 20_000,
        warn: (message) => api.logger.warn(message),
        ...(config?.diagnosticsFile
          ? { record: (entry) => appendFailure(config.diagnosticsFile!, entry) }
          : {}),
      }),
    );
    if (client) {
      api.lifecycle.onDispose?.(() => client.stop());
    }
  },
});
