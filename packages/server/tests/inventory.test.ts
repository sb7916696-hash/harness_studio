/**
 * Device model inventory: a fake home in a temp folder (Ollama manifests, LM Studio, a Hugging Face
 * cache, GGUF files, app configs holding planted fake keys) and a fake fetch. Offline, no GPU probe.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { InventoryService, parseGgufHeader, scanInventory, type FetchLike, type InventoryOptions, type InventoryReport } from "../src/inventory/index.js";
import { registerInventoryRoutes } from "../src/routes/inventory.js";
import { isLocalUrl } from "../src/inventory/runtimes.js";
import { fitFor } from "../src/inventory/names.js";

const GB = 1024 ** 3;
const PLANTED = ["sk-PLANTEDOPENAIKEY1234567890", "AIzaPLANTEDGOOGLEKEY12345678901234", "ghp_PLANTEDGITHUBTOKEN1234567890", "PLANTED-PASSWORD-xyz", "planted-bearer-secret-value-0001"];

const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

/** A GGUF file: a real v3 header with the metadata the scanner reads, padded to `size` bytes (sparse). */
function gguf(file: string, o: { name: string; arch: string; sizeLabel: string; ctx: number; size?: number }): void {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv = (k: string, t: number, v: Buffer) => Buffer.concat([str(k), u32(t), v]);
  const entries = [
    kv("general.architecture", 8, str(o.arch)),
    kv("general.name", 8, str(o.name)),
    kv("general.size_label", 8, str(o.sizeLabel)),
    kv(o.arch + ".context_length", 4, u32(o.ctx)),
    kv("tokenizer.ggml.model", 8, str("gpt2")),
  ];
  parts.push(Buffer.from("GGUF"), u32(3), u64(0), u64(entries.length), ...entries);
  const head = Buffer.concat(parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, head);
  fs.ftruncateSync(fd, o.size ?? 3_000_000);
  fs.closeSync(fd);
}

function fakeHome(): { home: string; env: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-inv-"));
  roots.push(root);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });

  // Ollama: two tags of one blob (latest and 7b) plus a different model with a capability list.
  const ol = path.join(home, ".ollama", "models");
  const sha = (c: string) => "sha256:" + c.repeat(64);
  const blob = (d: string) => path.join(ol, "blobs", d.replace(":", "-"));
  put(blob(sha("a")), JSON.stringify({ model_format: "gguf", model_type: "7.6B", file_type: "Q4_K_M", capabilities: ["completion", "tools"] }));
  put(blob(sha("b")), JSON.stringify({ model_format: "gguf", model_type: "3.2B", file_type: "Q8_0", capabilities: ["completion"] }));
  fs.writeFileSync(blob(sha("1")), "model-bytes");
  fs.writeFileSync(blob(sha("2")), "model-bytes-2");
  const manifest = (cfg: string, model: string, size: number) => JSON.stringify({ config: { digest: cfg }, layers: [{ mediaType: "application/vnd.ollama.image.model", digest: model, size }, { mediaType: "application/vnd.ollama.image.template", digest: sha("9"), size: 99 }] });
  put(path.join(ol, "manifests", "registry.ollama.ai", "library", "qwen2.5-coder", "7b"), manifest(sha("a"), sha("1"), 4_700_000_000));
  put(path.join(ol, "manifests", "registry.ollama.ai", "library", "qwen2.5-coder", "latest"), manifest(sha("a"), sha("1"), 4_700_000_000));
  put(path.join(ol, "manifests", "registry.ollama.ai", "library", "llama3.2", "3b"), manifest(sha("b"), sha("2"), 3_400_000_000));

  // LM Studio: a Qwen coder file (same model as Ollama's, other runtime) and a file nothing serves.
  gguf(path.join(home, ".lmstudio", "models", "Qwen", "Qwen2.5-Coder-7B-Instruct-GGUF", "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf"), { name: "Qwen2.5 Coder 7B Instruct", arch: "qwen2", sizeLabel: "7B", ctx: 32768, size: 4_700_000_000 / 1000 });
  gguf(path.join(home, ".lmstudio", "models", "TheBloke", "Mistral-7B-GGUF", "mistral-7b.Q5_K_M.gguf"), { name: "Mistral 7B", arch: "llama", sizeLabel: "7B", ctx: 8192, size: 5_000_000 });

  // Hugging Face cache: a GGUF repo, a safetensors repo with config.json, a dataset (ignored).
  const hub = path.join(home, ".cache", "huggingface", "hub");
  gguf(path.join(hub, "models--bartowski--Phi-4-GGUF", "snapshots", "abc", "Phi-4-Q4_K_M.gguf"), { name: "Phi 4", arch: "phi3", sizeLabel: "14B", ctx: 16384, size: 9_000_000 });
  put(path.join(hub, "models--acme--tiny-llm", "snapshots", "def", "config.json"), JSON.stringify({ max_position_embeddings: 4096, architectures: ["LlamaForCausalLM"] }));
  fs.writeFileSync(path.join(hub, "models--acme--tiny-llm", "snapshots", "def", "model.safetensors"), Buffer.alloc(2_000_000));
  put(path.join(hub, "datasets--acme--stuff", "snapshots", "x", "data.bin"), "data");

  // Loose GGUF files: one in Downloads, one under node_modules (skipped), one too deep (skipped).
  gguf(path.join(home, "Downloads", "loose-model-8b-Q4_K_M.gguf"), { name: "Loose 8B", arch: "llama", sizeLabel: "8B", ctx: 8192, size: 6_000_000 });
  gguf(path.join(home, "Downloads", "node_modules", "pkg", "hidden.gguf"), { name: "Hidden", arch: "llama", sizeLabel: "1B", ctx: 2048 });
  gguf(path.join(home, "Downloads", "a", "b", "c", "d", "e", "f", "toodeep.gguf"), { name: "Deep", arch: "llama", sizeLabel: "1B", ctx: 2048 });

  // App configs with planted fake credentials in every shape a real file uses.
  put(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({
    model: "anthropic/claude-sonnet-4",
    provider: {
      openrouter: { options: { baseURL: "https://openrouter.ai/api/v1?key=" + PLANTED[1], apiKey: PLANTED[0] }, models: { "qwen/qwen3-coder": { name: "Qwen3 Coder", limit: { context: 262144 }, tool_call: true } } },
      ollama: { options: { baseURL: "http://127.0.0.1:11434/v1" }, models: { "qwen2.5-coder:7b": {} } },
    },
  }));
  put(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", env: { ANTHROPIC_AUTH_TOKEN: PLANTED[2], ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5" } }));
  put(path.join(home, ".codex", "config.toml"), `model = "gpt-5-codex"\nmodel_provider = "openai"\napi_key = "${PLANTED[3]}"\n[model_providers.local]\nbase_url = "http://127.0.0.1:8080/v1"\nexperimental_bearer_token = "${PLANTED[4]}"\n`);
  put(path.join(home, ".aider.conf.yml"), `model: deepseek/deepseek-chat\nopenai-api-key: ${PLANTED[0]}\n`);
  put(path.join(home, ".continue", "config.json"), JSON.stringify({ models: [{ title: "Local Llama", provider: "ollama", model: "llama3.2:3b", apiBase: "http://localhost:11434", apiKey: PLANTED[1] }] }));
  return { home, env: {} };
}

/** Ollama and LM Studio answer; every other port refuses. */
function fakeFetch(opts: { ollama?: boolean; lmstudio?: boolean; hang?: boolean } = {}): FetchLike {
  const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  return (url, init) => {
    if (opts.hang === true) return new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("timeout"), { name: "TimeoutError" }))));
    if (opts.ollama !== false && url === "http://127.0.0.1:11434/api/tags") {
      return ok({ models: [
        { name: "qwen2.5-coder:7b", size: 4_700_000_000, digest: "m1", details: { format: "gguf", parameter_size: "7.6B", quantization_level: "Q4_K_M" } },
        { name: "nomic-embed-text:latest", size: 274_000_000, digest: "m2", details: { format: "gguf", parameter_size: "137M", quantization_level: "F16" } },
      ] });
    }
    if (opts.ollama !== false && url === "http://127.0.0.1:11434/api/show") {
      const model = JSON.parse(init?.body ?? "{}").model as string;
      return model.startsWith("nomic")
        ? ok({ capabilities: ["embedding"], model_info: { "general.architecture": "nomic-bert", "nomic-bert.context_length": 2048 } })
        : ok({ capabilities: ["completion", "tools"], model_info: { "general.architecture": "qwen2", "qwen2.context_length": 32768 } });
    }
    if (opts.lmstudio !== false && url === "http://127.0.0.1:1234/api/v0/models") {
      return ok({ data: [{ id: "qwen2.5-coder-7b-instruct", type: "llm", quantization: "Q4_K_M", compatibility_type: "gguf", state: "not-loaded", max_context_length: 32768, capabilities: ["tool_use"] }] });
    }
    return Promise.reject(new Error("connect ECONNREFUSED"));
  };
}

const base = (extra: Partial<InventoryOptions> = {}): InventoryOptions => ({ exec: async () => null, platform: "linux", ramBytes: 16 * GB, freeRamBytes: 8 * GB, ...extra });

async function scan(extra: Partial<InventoryOptions> = {}): Promise<{ report: InventoryReport; home: string }> {
  const { home, env } = fakeHome();
  const report = await scanInventory(base({ home, env, fetch: fakeFetch(), ...extra }));
  return { report, home };
}

describe("device model inventory", () => {
  it("reports served models, files on disk and app config models in one deduplicated list", async () => {
    const { report } = await scan();
    const by = (id: string) => report.models.find((m) => m.id === id);

    // Ollama: served and on disk are one entry, ready, with facts from both.
    const q = by("ollama/qwen2.5-coder:7b")!;
    expect(q.source).toBe("local-runtime");
    expect(q.alsoSeen).toContain("on-disk-file");
    expect(q.access).toBe("ready");
    expect(q).toMatchObject({ quantization: "Q4_K_M", parameterSize: "7.6B", contextWindow: 32768, toolCalling: true, format: "gguf", local: true, purpose: "chat" });
    expect(q.diskPath).toContain("blobs");
    expect(q.location).toBe("http://127.0.0.1:11434");
    expect(q.fitsThisMachine).toBe("yes");
    // An embedding model is labelled as such, not offered as a chat model.
    expect(by("ollama/nomic-embed-text:latest")!.purpose).toBe("embedding");
    // llama3.2:3b exists only as manifest+blob, and Ollama is running without listing it.
    expect(by("ollama/llama3.2:3b")!.access).toBe("file-only-not-served");
    // The 'latest' tag of qwen2.5-coder is a second manifest of the same blob, not served.
    expect(by("ollama/qwen2.5-coder:latest")).toBeDefined();

    // LM Studio: served entry absorbed the file with the same model under another name.
    const lm = by("lmstudio/qwen2.5-coder-7b-instruct")!;
    expect(lm.source).toBe("local-runtime");
    expect(lm.alsoSeen).toContain("on-disk-file");
    expect(lm.diskPath).toMatch(/Qwen2\.5-Coder-7B-Instruct-Q4_K_M\.gguf$/);
    expect(lm.contextWindow).toBe(32768);
    // The Mistral file in LM Studio's folder is not listed by the running LM Studio.
    const mistral = report.models.find((m) => m.name === "mistral-7b.Q5_K_M")!;
    expect(mistral.access).toBe("file-only-not-served");
    expect(mistral.quantization).toBe("Q5_K_M");
    expect(mistral.contextWindow).toBe(8192);

    // Hugging Face: GGUF repo, safetensors repo; the dataset is ignored.
    expect(by("huggingface/bartowski/Phi-4-GGUF/Phi-4-Q4_K_M")).toMatchObject({ format: "gguf", contextWindow: 16384, parameterSize: "14B" });
    expect(by("huggingface/acme/tiny-llm")).toMatchObject({ format: "safetensors", contextWindow: 4096, purpose: "chat" });
    expect(report.models.some((m) => m.id.includes("datasets") || m.id.includes("stuff"))).toBe(false);

    // Loose GGUF: Downloads found; node_modules and too-deep files are not.
    expect(report.models.some((m) => m.name === "loose-model-8b-Q4_K_M")).toBe(true);
    expect(report.models.some((m) => /hidden|toodeep/i.test(m.name))).toBe(false);

    // App configs: provider + model names only.
    expect(by("opencode/openrouter/qwen/qwen3-coder")).toMatchObject({ source: "app-config", provider: "openrouter", contextWindow: 262144, toolCalling: true, access: "ready", local: false, fitsThisMachine: "not-applicable" });
    expect(by("opencode/ollama/qwen2.5-coder:7b")).toMatchObject({ local: true, access: "ready" });
    expect(report.models.find((m) => m.owner === "claude-code" && m.name === "opus")!.access).toBe("needs-login");
    expect(report.models.some((m) => m.owner === "claude-code" && m.name === "claude-sonnet-4-5")).toBe(true);
    expect(report.models.some((m) => m.owner === "codex" && m.name === "gpt-5-codex")).toBe(true);
    expect(report.models.some((m) => m.owner === "aider" && m.name === "deepseek-chat" && m.provider === "deepseek")).toBe(true);
    expect(report.models.some((m) => m.owner === "continue" && m.name === "llama3.2:3b")).toBe(true);
  });

  it("dedupes: one blob counts once on disk and the same model under two runtimes is one duplicate group", async () => {
    const { report } = await scan();
    // Two Ollama tags of one blob: disk bytes include it once.
    const tags = report.models.filter((m) => m.owner === "ollama" && m.name.startsWith("qwen2.5-coder:"));
    expect(tags).toHaveLength(2);
    expect(new Set(tags.map((m) => m.blobId)).size).toBe(1);
    const dup = report.summary.duplicates.find((d) => d.owners.includes("ollama") && d.owners.includes("lmstudio"));
    expect(dup).toBeDefined();
    expect(dup!.names.length).toBeGreaterThanOrEqual(2);
    expect(report.models.filter((m) => m.duplicateGroup === dup!.group).length).toBeGreaterThanOrEqual(2);
    // Ids are unique.
    expect(new Set(report.models.map((m) => m.id)).size).toBe(report.models.length);
    const blobsCounted = new Map<string, number>();
    for (const m of report.models) if (m.diskPath !== null && m.sizeBytes !== null) blobsCounted.set(m.blobId ?? m.diskPath, m.sizeBytes);
    expect(tags.every((m) => /sha256:1{64}$/.test(m.blobId ?? ""))).toBe(true);
    expect(report.summary.totals.diskBytes).toBe([...blobsCounted.values()].reduce((a, b) => a + b, 0));
  });

  it("never lets a planted key, token or password reach the report", async () => {
    const { report } = await scan();
    const text = JSON.stringify(report);
    for (const secret of PLANTED) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/PLANTED/i);
    // The key in a URL query is dropped, the host kept.
    expect(report.models.find((m) => m.id === "opencode/openrouter/qwen/qwen3-coder")!.location).toBe("https://openrouter.ai/api/v1");
    // No property name that suggests a credential survives anywhere.
    expect(text).not.toMatch(/"[A-Za-z_]*(apiKey|token|secret|password)[A-Za-z_]*":/i);
  });

  it("redacts a secret that arrives through a runtime's own model name", async () => {
    const { home, env } = fakeHome();
    const leaky: FetchLike = async (url) => url.endsWith("/v1/models") && url.includes(":8080") ? { ok: true, status: 200, json: async () => ({ data: [{ id: "model-" + PLANTED[0] }] }) } : Promise.reject(new Error("refused"));
    const report = await scanInventory(base({ home, env, fetch: leaky }));
    expect(JSON.stringify(report)).not.toContain(PLANTED[0]);
    expect(report.models.some((m) => m.owner === "llamacpp")).toBe(true);
  });

  it("turns unreachable runtimes into warnings, never errors", async () => {
    const { report } = await scan({ fetch: fakeFetch({ ollama: false, lmstudio: false }) });
    expect(report.runtimes.every((r) => !r.running)).toBe(true);
    expect(report.warnings.some((w) => /Ollama is not running/.test(w))).toBe(true);
    expect(report.warnings.some((w) => /LM Studio is not running/.test(w))).toBe(true);
    // Files still show, now as waiting for their runtime to start (Ollama's folder exists).
    expect(report.models.find((m) => m.id === "ollama/llama3.2:3b")!.access).toBe("runtime-not-running");
    expect(report.models.find((m) => m.id === "ollama/llama3.2:3b")!.accessNote).toMatch(/Start Ollama/);
    expect(report.models.find((m) => m.owner === "gguf-files")!.access).toBe("file-only-not-served");
    expect(report.summary.totals.byAccess["runtime-not-running"]).toBeGreaterThan(0);
  });

  it("gives up on a runtime that hangs after the timeout, with a warning", async () => {
    const t0 = Date.now();
    const { report } = await scan({ fetch: fakeFetch({ hang: true }), runtimeTimeoutMs: 60 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(report.warnings.some((w) => /Ollama is not running.*no answer within 60 ms/.test(w))).toBe(true);
    expect(report.models.length).toBeGreaterThan(0);
  });

  it("stops at its bounds and says so", async () => {
    const few = await scan({ maxDiskModels: 3 });
    expect(few.report.models.filter((m) => m.source === "on-disk-file").length).toBeLessThanOrEqual(3);
    expect(few.report.partial).toBe(true);
    expect(few.report.warnings.some((w) => /Stopped after 3 model files/.test(w))).toBe(true);

    const shallow = await scan({ maxDepth: 1 });
    expect(shallow.report.models.some((m) => m.name === "loose-model-8b-Q4_K_M")).toBe(true);

    const entries = await scan({ maxEntriesVisited: 5 });
    expect(entries.report.warnings.some((w) => /folder entries/.test(w))).toBe(true);

    // The overall deadline returns what exists with a warning, not a hang.
    const t0 = Date.now();
    const late = await scan({ fetch: fakeFetch({ hang: true }), runtimeTimeoutMs: 10_000, scanDeadlineMs: 80 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(late.report.partial).toBe(true);
    expect(late.report.warnings.some((w) => /report is partial/.test(w))).toBe(true);
  });

  it("only probes localhost", () => {
    expect(isLocalUrl("http://127.0.0.1:11434/api/tags")).toBe(true);
    expect(isLocalUrl("http://localhost:1234/v1/models")).toBe(true);
    expect(isLocalUrl("http://192.168.1.5:11434/api/tags")).toBe(false);
    expect(isLocalUrl("https://api.example.com/v1/models")).toBe(false);
  });

  it("judges memory fit and says unknown when it cannot know", () => {
    const m = (ram: number | null, vram: number | null) => ({ platform: "win32", ramTotalBytes: ram, ramFreeBytes: null, cpuCores: 8, cpuModel: null, gpus: [], vramBytes: vram, diskFree: [] });
    expect(fitFor(4 * GB, m(16 * GB, 8 * GB)).verdict).toBe("yes");
    expect(fitFor(4 * GB, m(16 * GB, 8 * GB)).note).toMatch(/GPU memory/);
    expect(fitFor(7 * GB, m(16 * GB, 4 * GB)).note).toMatch(/CPU/);
    expect(fitFor(12 * GB, m(16 * GB, null)).verdict).toBe("tight");
    expect(fitFor(40 * GB, m(16 * GB, null)).verdict).toBe("no");
    expect(fitFor(null, m(16 * GB, null)).verdict).toBe("unknown");
    expect(fitFor(4 * GB, m(null, null)).verdict).toBe("unknown");
  });

  it("marks a model too large for this machine and keeps it out of the coding picks", async () => {
    const { report } = await scan({ ramBytes: 6 * GB });
    const phi = report.models.find((m) => m.name === "Phi-4-Q4_K_M")!;
    expect(phi.sizeBytes).toBe(9_000_000); // the fixture file is small; the verdict follows the size on disk
    const big = await scan({ ramBytes: 1 * GB });
    expect(big.report.models.find((m) => m.id === "ollama/qwen2.5-coder:7b")!.fitsThisMachine).toBe("no");
    expect(big.report.summary.bestForCoding.picks.some((p) => p.id === "ollama/qwen2.5-coder:7b")).toBe(false);
  });

  it("summarises what the user has and can use, and picks coding models with a stated confidence", async () => {
    const { report } = await scan();
    const s = report.summary;
    expect(s.totals.models).toBe(report.models.length);
    expect(s.totals.bySource["local-runtime"]).toBeGreaterThan(0);
    expect(s.readyNow.some((m) => m.id === "ollama/qwen2.5-coder:7b")).toBe(true);
    expect(s.needsStep.some((n) => n.owner === "claude-code" && n.access === "needs-login" && /signed in/i.test(n.step))).toBe(true);
    expect(s.filesNoRuntimeServes.some((f) => /mistral/.test(f.name) && /LM Studio|llama\.cpp|Ollama/.test(f.suggestion))).toBe(true);
    expect(s.filesNoRuntimeServes.find((f) => f.id.includes("tiny-llm"))!.suggestion).toMatch(/convert|vLLM/i);
    expect(s.bestForCoding.rules.length).toBeGreaterThan(3);
    expect(s.bestForCoding.picks[0]!.name).toMatch(/qwen2\.5-coder/i);
    expect(s.bestForCoding.picks[0]!.confidence).toBe("high");
    expect(s.bestForCoding.picks.every((p) => !/embed/.test(p.name))).toBe(true);
    expect(s.headline).toMatch(/can reach \d+ models/);
  });

  it("accepts an injected list of app models and does not call anything for them", async () => {
    const { report } = await scan({
      appModels: [
        { appId: "opencode", appName: "OpenCode", modelId: "opencode/big-pickle", label: "Big Pickle", access: "free", tested: null },
        { appId: "antigravity-cli", appName: "Antigravity", modelId: "gemini-3-pro", label: "Gemini 3 Pro", access: "login", tested: null },
        { appId: "codex", modelId: "gpt-5", access: "paid", tested: "ok" },
      ],
    });
    const get = (id: string) => report.models.find((m) => m.id === id)!;
    expect(get("opencode/opencode/big-pickle")).toMatchObject({ source: "app-listed", access: "ready", local: false });
    expect(get("antigravity-cli/gemini-3-pro").access).toBe("needs-login");
    expect(get("antigravity-cli/gemini-3-pro").accessNote).toMatch(/sign in once/);
    expect(get("codex/gpt-5").access).toBe("ready");
    expect(report.summary.totals.bySource["app-listed"]).toBe(3);
  });

  it("honours OLLAMA_MODELS and HF_HOME", async () => {
    const { home } = fakeHome();
    const alt = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-inv-alt-"));
    roots.push(alt);
    const ol = path.join(alt, "ollama");
    put(path.join(ol, "manifests", "registry.ollama.ai", "library", "gemma3", "4b"), JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: "sha256:" + "c".repeat(64), size: 3_300_000_000 }] }));
    gguf(path.join(alt, "hf", "hub", "models--x--y-GGUF", "snapshots", "s", "y-Q4_K_M.gguf"), { name: "Y", arch: "llama", sizeLabel: "1B", ctx: 4096 });
    const report = await scanInventory(base({ home, env: { OLLAMA_MODELS: ol, HF_HOME: path.join(alt, "hf") }, fetch: fakeFetch({ ollama: false, lmstudio: false }) }));
    expect(report.models.some((m) => m.id === "ollama/gemma3:4b")).toBe(true);
    expect(report.models.some((m) => m.id.startsWith("huggingface/x/y-GGUF"))).toBe(true);
    // The default Ollama folder was not used.
    expect(report.models.some((m) => m.id === "ollama/llama3.2:3b")).toBe(false);
  });

  it("reads a GGUF header and survives a damaged one", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "thevel-gguf-")), "m.gguf");
    roots.push(path.dirname(f));
    gguf(f, { name: "Test", arch: "qwen3", sizeLabel: "4B", ctx: 40960 });
    const facts = parseGgufHeader(fs.readFileSync(f).subarray(0, 4096));
    expect(facts).toMatchObject({ name: "Test", arch: "qwen3", sizeLabel: "4B", contextLength: 40960 });
    expect(parseGgufHeader(Buffer.from("not a model file at all, just text"))).toBeNull();
    expect(() => parseGgufHeader(fs.readFileSync(f).subarray(0, 40))).not.toThrow();
  });

  it("returns machine facts from RAM, CPU and an injected GPU probe", async () => {
    const { home, env } = fakeHome();
    const report = await scanInventory(base({ home, env, fetch: fakeFetch(), exec: async (file) => (file === "nvidia-smi" ? "NVIDIA GeForce RTX 4060, 8188\n" : null) }));
    expect(report.machine.ramTotalBytes).toBe(16 * GB);
    expect(report.machine.cpuCores).toBeGreaterThan(0);
    expect(report.machine.gpus[0]).toMatchObject({ name: "NVIDIA GeForce RTX 4060", source: "nvidia-smi" });
    expect(report.machine.vramBytes).toBe(8188 * 1024 * 1024);
    expect(report.machine.diskFree.length).toBeGreaterThan(0);
  });
});

describe("scrubbing", () => {
  it("scrubs key shapes but keeps blob digests", async () => {
    const { scrubString } = await import("../src/inventory/redact.js");
    expect(scrubString("x " + "f".repeat(48) + " y")).toBe("x [redacted] y");
    expect(scrubString("blobs/sha256-" + "a".repeat(64))).toBe("blobs/sha256-" + "a".repeat(64));
    expect(scrubString("Authorization: Bearer abcdefghijklmnop1234")).not.toContain("abcdefghijklmnop1234");
  });
});

describe("inventory route", () => {
  it("serves the cached report, refreshes on POST, and reuses the model pool's list", async () => {
    const { home, env } = fakeHome();
    let scans = 0;
    const countingFetch: FetchLike = (url, init) => { if (url.endsWith("/api/tags")) scans++; return fakeFetch()(url, init); };
    const app = Fastify();
    const pool = { view: () => ({ agents: [{ agentId: "opencode", name: "OpenCode" }], models: [{ agentId: "opencode", modelId: "opencode/big-pickle", label: "Big Pickle", access: "free", contextWindow: 200000, tools: true, reasoning: false, gone: false, state: "priors only", reason: "" }, { agentId: "opencode", modelId: "old/model", label: "Old", access: "free", contextWindow: null, tools: null, reasoning: null, gone: true, state: "excluded", reason: "" }] }) };
    registerInventoryRoutes(app, { modelPool: pool }, () => base({ home, env, fetch: countingFetch }));
    const first = (await app.inject({ method: "GET", url: "/api/inventory" })).json<InventoryReport>();
    const second = (await app.inject({ method: "GET", url: "/api/inventory" })).json<InventoryReport>();
    expect(second.generatedAt).toBe(first.generatedAt);
    expect(scans).toBe(1);
    expect(first.models.some((m) => m.id === "opencode/opencode/big-pickle")).toBe(true);
    expect(first.models.some((m) => m.id.includes("old/model"))).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    const refreshed = (await app.inject({ method: "POST", url: "/api/inventory/refresh" })).json<InventoryReport>();
    expect(refreshed.generatedAt).toBeGreaterThan(first.generatedAt);
    expect(scans).toBe(2);
    await app.close();
  });

  it("shares one scan between simultaneous callers and expires the cache", async () => {
    let now = 1_000_000;
    let scans = 0;
    const svc = new InventoryService(() => { scans++; return base({ skip: ["runtimes", "disk", "configs", "machine"], now: () => now }); }, 60_000, () => now);
    const [a, b] = await Promise.all([svc.get(), svc.get()]);
    expect(a).toBe(b);
    expect(scans).toBe(1);
    now += 30_000;
    await svc.get();
    expect(scans).toBe(1);
    now += 40_000;
    await svc.get();
    expect(scans).toBe(2);
  });
});
