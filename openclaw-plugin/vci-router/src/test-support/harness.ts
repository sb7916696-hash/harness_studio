import { fileURLToPath } from "node:url";
import type {
  DecisionBatchV2,
  DecisionProviderContextV2,
  DecisionQuestionV2,
} from "openclaw/plugin-sdk/decisions";
import type { WorkerConfig } from "../config.js";
import { ERROR_CLASSES, INTENTS, LEVELS, TIMES, UNCLEAR_KINDS } from "../protocol.js";

const fakeWorker = fileURLToPath(new URL("./fake-worker.mjs", import.meta.url));

export function fakeWorkerConfig(
  mode: string,
  argument = "",
  overrides: Partial<WorkerConfig> = {},
) {
  return {
    command: process.execPath,
    args: [fakeWorker, mode, argument],
    cwd: process.cwd(),
    startupTimeoutMs: 10_000,
    requestTimeoutMs: 5_000,
    ...overrides,
  } satisfies WorkerConfig;
}

function choice(labels: readonly string[]): DecisionQuestionV2 {
  return { type: "choice", criteria: Object.fromEntries(labels.map((label) => [label, label])) };
}

export function routeBatch(text: string, applications?: readonly string[]): DecisionBatchV2 {
  return {
    state: { type: "text", text },
    questions: {
      intent: choice(INTENTS),
      level: choice(LEVELS),
      time: choice(TIMES),
      unclear: choice([...UNCLEAR_KINDS, "clear"]),
      ...(applications ? { application: choice([...applications, "none"]) } : {}),
    },
  };
}

export function errorBatch(text: string): DecisionBatchV2 {
  return { state: { type: "text", text }, questions: { error_class: choice(ERROR_CLASSES) } };
}

export function providerContext(
  overrides: Partial<DecisionProviderContextV2> = {},
): DecisionProviderContextV2 {
  return {
    model: { id: "routing-facts", provider: "vci-router", name: "VCI routing facts" },
    config: {},
    auth: { apiKey: "vci-router-local", mode: "api-key" },
    signal: new AbortController().signal,
    deadlineMonotonicMs: performance.now() + 20_000,
    isAdmissible: () => true,
    ...overrides,
  };
}
