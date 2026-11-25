import path from "node:path";
import { Type } from "typebox";

export const ConfigSchema = Type.Object(
  {
    python: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, default: "python" })),
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    backend: Type.Optional(
      Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" }),
    ),
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    threads: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
    startupTimeoutMs: Type.Optional(
      Type.Integer({ minimum: 1000, maximum: 600000, default: 120000 }),
    ),
    requestTimeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 30000, default: 20000 })),
    diagnosticsFile: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  },
  { additionalProperties: false },
);

export type WorkerConfig = {
  /** Interpreter command, and the arguments that start the worker module. */
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startupTimeoutMs: number;
  readonly requestTimeoutMs: number;
  /** Optional JSONL file that receives one failure record (cause, reason, request key; never text) per failed decision. */
  readonly diagnosticsFile?: string;
};

function text(value: unknown, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid VCI router configuration: ${name} must be a non-empty string.`);
  }
  return value;
}

function integer(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid VCI router configuration: ${name} must be an integer ${min}-${max}.`);
  }
  return value;
}

/** Returns undefined until cwd, backend and model are all set: the provider then stays unavailable. */
export function resolveWorkerConfig(
  config: Record<string, unknown> | undefined,
  resolvePath: (value: string) => string,
): WorkerConfig | undefined {
  const cwd = text(config?.cwd, "cwd");
  const backend = text(config?.backend, "backend");
  const model = text(config?.model, "model");
  const python = text(config?.python, "python") ?? "python";
  const threads = integer(config?.threads, "threads", 1, 32);
  const startupTimeoutMs = integer(config?.startupTimeoutMs, "startupTimeoutMs", 1000, 600000);
  const requestTimeoutMs = integer(config?.requestTimeoutMs, "requestTimeoutMs", 100, 30000);
  const diagnosticsFile = text(config?.diagnosticsFile, "diagnosticsFile");
  if (!cwd || !backend || !model) {
    return undefined;
  }
  const args = ["-m", "vci_brain.inference.worker", "--backend", backend, "--model", model];
  if (threads !== undefined) {
    args.push("--threads", String(threads));
  }
  return {
    command: python,
    args,
    cwd: path.resolve(resolvePath(cwd)),
    startupTimeoutMs: startupTimeoutMs ?? 120_000,
    requestTimeoutMs: requestTimeoutMs ?? 20_000,
    ...(diagnosticsFile ? { diagnosticsFile: path.resolve(resolvePath(diagnosticsFile)) } : {}),
  };
}
