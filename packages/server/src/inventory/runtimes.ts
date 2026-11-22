/**
 * Local model runtimes that answer on this computer: Ollama, LM Studio, llama.cpp / llamafile /
 * vLLM style servers, Jan, GPT4All. Localhost only, short timeout, GET listing calls only (plus
 * Ollama's read-only /api/show for details). Unreachable is a normal answer, not an error.
 */
import { paramsFromName, purposeFromName, quantFromName } from "./names.js";
import type { FetchLike, InventoryModel, ModelFormat, RuntimeStatus } from "./types.js";

export interface RuntimeProbe {
  id: string;
  name: string;
  port: number;
  /** What the port is when its owner cannot be told apart (8080 is llama.cpp or llamafile or LocalAI). */
  kind: "ollama" | "lmstudio" | "openai";
}

export const RUNTIME_PROBES: RuntimeProbe[] = [
  { id: "ollama", name: "Ollama", port: 11434, kind: "ollama" },
  { id: "lmstudio", name: "LM Studio", port: 1234, kind: "lmstudio" },
  { id: "llamacpp", name: "llama.cpp / llamafile server", port: 8080, kind: "openai" },
  { id: "llamacpp-8081", name: "llama.cpp server (port 8081)", port: 8081, kind: "openai" },
  { id: "jan", name: "Jan", port: 1337, kind: "openai" },
  { id: "gpt4all", name: "GPT4All", port: 4891, kind: "openai" },
  { id: "openai-compat-8000", name: "OpenAI-compatible server (port 8000, vLLM style)", port: 8000, kind: "openai" },
];

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname === "::1" ? "[::1]" : new URL(url).hostname);
  } catch {
    return false;
  }
}

async function getJson(fetchFn: FetchLike, url: string, timeoutMs: number, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<unknown> {
  if (!isLocalUrl(url)) throw new Error("not a localhost address");
  const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export type Partial_ = Omit<InventoryModel, "fitsThisMachine" | "fitNote" | "duplicateGroup">;

function base(owner: string, ownerName: string, modelId: string, url: string): Partial_ {
  return {
    id: owner + "/" + modelId, modelId, name: modelId, source: "local-runtime", alsoSeen: [], owner, ownerName, provider: null,
    location: url, diskPath: null, blobId: null, sizeBytes: null, format: null, quantization: quantFromName(modelId),
    parameterSize: null, contextWindow: null, toolCalling: null, vision: null, reasoning: null,
    purpose: purposeFromName(modelId), local: true, access: "ready", accessNote: ownerName + " is running and serves it.",
  };
}

async function ollama(p: RuntimeProbe, fetchFn: FetchLike, timeoutMs: number): Promise<Partial_[]> {
  const root = "http://127.0.0.1:" + p.port;
  const tags = rec(await getJson(fetchFn, root + "/api/tags", timeoutMs));
  const list = arr(tags.models).slice(0, 200);
  const models = list.map((raw): Partial_ => {
    const m = rec(raw);
    const name = str(m.name) ?? str(m.model) ?? "unknown";
    const d = rec(m.details);
    const out = base(p.id, p.name, name, root);
    out.sizeBytes = num(m.size);
    out.blobId = str(m.digest) !== null ? "ollama:" + str(m.digest) : null;
    out.format = str(d.format) === "gguf" ? "gguf" : "ollama-blob";
    out.quantization = str(d.quantization_level) ?? out.quantization;
    out.parameterSize = str(d.parameter_size) ?? paramsFromName(name)?.label ?? null;
    if (/cloud/i.test(name) || str(m.remote_host) !== null) { out.local = false; out.sizeBytes = null; out.format = "remote"; out.accessNote = "Ollama cloud model: needs your Ollama sign-in."; out.access = "needs-login"; }
    return out;
  });
  // Capabilities and context window: one read-only call per model, bounded.
  for (let i = 0; i < Math.min(models.length, 40); i += 8) {
    await Promise.all(models.slice(i, i + 8).map(async (out) => {
      try {
        const info = rec(await getJson(fetchFn, root + "/api/show", timeoutMs, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: out.modelId }) }));
        const caps = arr(info.capabilities).map(String);
        if (caps.length > 0) {
          out.toolCalling = caps.includes("tools");
          out.vision = caps.includes("vision");
          out.reasoning = caps.includes("thinking");
          if (caps.includes("embedding") && !caps.includes("completion")) out.purpose = "embedding";
          else if (caps.includes("completion")) out.purpose = "chat";
        }
        const mi = rec(info.model_info);
        const arch = str(mi["general.architecture"]);
        out.contextWindow = (arch !== null ? num(mi[arch + ".context_length"]) : null) ?? out.contextWindow;
        out.parameterSize = out.parameterSize ?? str(rec(info.details).parameter_size);
      } catch { /* details are optional */ }
    }));
  }
  return models;
}

async function lmstudio(p: RuntimeProbe, fetchFn: FetchLike, timeoutMs: number): Promise<Partial_[]> {
  const root = "http://127.0.0.1:" + p.port;
  let data: unknown[];
  let rich = true;
  try {
    data = arr(rec(await getJson(fetchFn, root + "/api/v0/models", timeoutMs)).data);
  } catch {
    rich = false;
    data = arr(rec(await getJson(fetchFn, root + "/v1/models", timeoutMs)).data);
  }
  return data.slice(0, 300).map((raw) => {
    const m = rec(raw);
    const id = str(m.id) ?? "unknown";
    const out = base(p.id, p.name, id, root);
    if (rich) {
      const type = str(m.type);
      out.purpose = type === "embeddings" ? "embedding" : type === "llm" || type === "vlm" ? "chat" : out.purpose;
      out.vision = type === "vlm" ? true : type === "llm" ? false : null;
      out.quantization = str(m.quantization) ?? out.quantization;
      out.format = (str(m.compatibility_type) ?? "") === "gguf" ? "gguf" : str(m.compatibility_type) === "mlx" ? "other" : null;
      out.contextWindow = num(m.max_context_length);
      const caps = arr(m.capabilities).map(String);
      if (caps.length > 0 || type === "llm") out.toolCalling = caps.includes("tool_use");
      out.accessNote = str(m.state) === "loaded" ? "LM Studio has it loaded now." : "LM Studio has it downloaded and loads it when first asked.";
    }
    out.parameterSize = paramsFromName(id)?.label ?? null;
    return out;
  });
}

async function openai(p: RuntimeProbe, fetchFn: FetchLike, timeoutMs: number): Promise<Partial_[]> {
  const root = "http://127.0.0.1:" + p.port;
  const data = arr(rec(await getJson(fetchFn, root + "/v1/models", timeoutMs)).data);
  return data.slice(0, 200).map((raw) => {
    const m = rec(raw);
    const id = str(m.id) ?? "unknown";
    const out = base(p.id, p.name, id, root);
    const meta = rec(m.meta);
    out.sizeBytes = num(meta.size);
    out.contextWindow = num(meta.n_ctx_train) ?? num(m.max_model_len) ?? null;
    const np = num(meta.n_params);
    out.parameterSize = np !== null ? (np / 1e9).toFixed(1) + "B" : paramsFromName(id)?.label ?? null;
    if (/\.gguf$/i.test(id) || out.sizeBytes !== null) out.format = "gguf" as ModelFormat;
    out.purpose = purposeFromName(id) === "unknown" ? "chat" : purposeFromName(id);
    return out;
  });
}

export interface RuntimeScan {
  runtimes: RuntimeStatus[];
  models: Partial_[];
  warnings: string[];
}

export async function scanRuntimes(fetchFn: FetchLike, timeoutMs: number): Promise<RuntimeScan> {
  const warnings: string[] = [];
  const models: Partial_[] = [];
  const runtimes: RuntimeStatus[] = [];
  const results = await Promise.all(RUNTIME_PROBES.map(async (p) => {
    const url = "http://127.0.0.1:" + p.port;
    try {
      const found = await (p.kind === "ollama" ? ollama(p, fetchFn, timeoutMs) : p.kind === "lmstudio" ? lmstudio(p, fetchFn, timeoutMs) : openai(p, fetchFn, timeoutMs));
      return { p, url, found, error: null as string | null };
    } catch (e) {
      return { p, url, found: null, error: (e as Error).name === "TimeoutError" ? "no answer within " + timeoutMs + " ms" : (e as Error).message };
    }
  }));
  for (const r of results) {
    if (r.found !== null) {
      runtimes.push({ id: r.p.id, name: r.p.name, url: r.url, running: true, modelCount: r.found.length });
      models.push(...r.found);
    } else {
      runtimes.push({ id: r.p.id, name: r.p.name, url: r.url, running: false, modelCount: 0, error: r.error ?? "not running" });
      // Only the two big runtimes are worth a warning: the rest are guesses at common ports.
      if (r.p.kind !== "openai") warnings.push(r.p.name + " is not running at " + r.url + " (" + (r.error ?? "no answer") + ").");
    }
  }
  return { runtimes, models, warnings };
}

