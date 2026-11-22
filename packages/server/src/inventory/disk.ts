/**
 * Model files on disk: Ollama manifests and blobs, LM Studio, the Hugging Face hub cache, GPT4All,
 * Jan, and loose GGUF files in common folders. Read-only. Only file names, sizes, manifest JSON
 * and the first bytes of a GGUF header (its model facts) are read; weights and everything else
 * stay unread. Bounded in depth, entries visited, models found and time.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { paramsFromName, purposeFromName, quantFromName } from "./names.js";
import type { Partial_ } from "./runtimes.js";
import type { InventoryOptions, Purpose } from "./types.js";

export interface DiskContext {
  home: string;
  env: NodeJS.ProcessEnv;
  deadline: number;
  now: () => number;
  maxModels: number;
  maxDepth: number;
  maxEntries: number;
  models: Partial_[];
  warnings: string[];
  visited: number;
  seenPaths: Set<string>;
  /** Folders that exist and belong to a runtime, whether or not they hold a model: tells which runtimes are installed. */
  presentRuntimes: Set<string>;
  hit: { models: boolean; entries: boolean; time: boolean };
}

export function newDiskContext(opts: InventoryOptions, home: string, env: NodeJS.ProcessEnv, deadline: number): DiskContext {
  return {
    home, env, deadline, now: opts.now ?? Date.now,
    maxModels: opts.maxDiskModels ?? 300, maxDepth: opts.maxDepth ?? 4, maxEntries: opts.maxEntriesVisited ?? 40_000,
    models: [], warnings: [], visited: 0, seenPaths: new Set(), presentRuntimes: new Set(),
    hit: { models: false, entries: false, time: false },
  };
}

const SKIP_DIRS = new Set(["node_modules", ".git", "windows", "program files", "program files (x86)", "programdata", "$recycle.bin", "system volume information", "appdata", ".venv", "venv", "site-packages", "__pycache__", "$windows.~bt", "recovery", ".npm", ".gradle", ".nuget"]);

const exists = async (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);

function out(ctx: DiskContext): boolean {
  if (ctx.now() > ctx.deadline) { ctx.hit.time = true; return true; }
  if (ctx.models.length >= ctx.maxModels) { ctx.hit.models = true; return true; }
  if (ctx.visited >= ctx.maxEntries) { ctx.hit.entries = true; return true; }
  return false;
}

function add(ctx: DiskContext, m: Partial_): void {
  if (ctx.models.length >= ctx.maxModels) { ctx.hit.models = true; return; }
  ctx.models.push(m);
}

function blank(owner: string, ownerName: string, modelId: string, name: string, diskPath: string): Partial_ {
  return {
    id: owner + "/" + modelId, modelId, name, source: "on-disk-file", alsoSeen: [], owner, ownerName, provider: null, location: null, diskPath,
    blobId: null, sizeBytes: null, format: null, quantization: quantFromName(name), parameterSize: paramsFromName(name)?.label ?? null,
    contextWindow: null, toolCalling: null, vision: null, reasoning: null, purpose: purposeFromName(name) === "unknown" ? "chat" : purposeFromName(name),
    local: true, access: "file-only-not-served", accessNote: "",
  };
}

// ---------- GGUF header ----------

const FILE_TYPES: Record<number, string> = { 0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 32: "BF16" };

export interface GgufFacts { name?: string; sizeLabel?: string; arch?: string; contextLength?: number; quant?: string }

/** Parses the leading key/value metadata of a GGUF file; stops at the tokenizer, whose arrays are huge. */
export function parseGgufHeader(buf: Buffer): GgufFacts | null {
  try {
    if (buf.length < 24 || buf.toString("latin1", 0, 4) !== "GGUF") return null;
    let o = 4;
    const version = buf.readUInt32LE(o); o += 4;
    if (version < 2 || version > 3) return null;
    o += 8; // tensor count
    const kvCount = Number(buf.readBigUInt64LE(o)); o += 8;
    const facts: GgufFacts = {};
    const sizes: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    const readStr = (): string => {
      const len = Number(buf.readBigUInt64LE(o)); o += 8;
      if (len > 1 << 20 || o + len > buf.length) throw new RangeError("string");
      const s = buf.toString("utf-8", o, o + len); o += len; return s;
    };
    const readVal = (t: number, keep: boolean): string | number | null => {
      if (t === 8) return keep ? readStr() : (readStr(), null);
      if (t === 9) {
        const et = buf.readUInt32LE(o); o += 4;
        const n = Number(buf.readBigUInt64LE(o)); o += 8;
        if (et === 8) for (let i = 0; i < n; i++) readStr();
        else { const w = sizes[et]; if (w === undefined) throw new RangeError("type"); o += w * n; }
        if (o > buf.length) throw new RangeError("array");
        return null;
      }
      const w = sizes[t];
      if (w === undefined) throw new RangeError("type");
      let v: number | null = null;
      if (keep) v = t === 4 ? buf.readUInt32LE(o) : t === 5 ? buf.readInt32LE(o) : t === 10 ? Number(buf.readBigUInt64LE(o)) : t === 11 ? Number(buf.readBigInt64LE(o)) : t === 2 ? buf.readUInt16LE(o) : t === 0 ? buf.readUInt8(o) : null;
      o += w;
      if (o > buf.length) throw new RangeError("value");
      return v;
    };
    for (let i = 0; i < kvCount; i++) {
      const key = readStr();
      if (key.startsWith("tokenizer.")) break;
      const t = buf.readUInt32LE(o); o += 4;
      const wanted = key === "general.name" || key === "general.size_label" || key === "general.architecture" || key === "general.file_type" || key.endsWith(".context_length");
      const v = readVal(t, wanted);
      if (key === "general.name" && typeof v === "string") facts.name = v;
      else if (key === "general.size_label" && typeof v === "string") facts.sizeLabel = v;
      else if (key === "general.architecture" && typeof v === "string") facts.arch = v;
      else if (key === "general.file_type" && typeof v === "number") facts.quant = FILE_TYPES[v];
      else if (key.endsWith(".context_length") && typeof v === "number") facts.contextLength = v;
    }
    return facts;
  } catch {
    return null; // a header we could not read is still a model file
  }
}

async function readHeader(file: string): Promise<GgufFacts | null> {
  let fh: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    fh = await fs.open(file, "r");
    const buf = Buffer.alloc(512 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return parseGgufHeader(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function ggufEntry(ctx: DiskContext, owner: string, ownerName: string, file: string, size: number, idPrefix = "", shards = 1): Promise<void> {
  const base = path.basename(file).replace(/\.gguf$/i, "").replace(/-0000\d-of-0000\d$/i, "");
  const m = blank(owner, ownerName, (idPrefix !== "" ? idPrefix + "/" : "") + base, base, file);
  m.sizeBytes = size;
  m.format = "gguf";
  m.blobId = "file:" + path.resolve(file).toLowerCase();
  const h = await readHeader(file);
  if (h !== null) {
    m.contextWindow = h.contextLength ?? null;
    m.quantization = m.quantization ?? h.quant ?? null;
    m.parameterSize = m.parameterSize ?? h.sizeLabel ?? null;
    if (h.arch !== undefined && /bert|nomic-bert|t5encoder/.test(h.arch)) m.purpose = "embedding";
    if (h.arch === "clip") m.purpose = "unknown";
  }
  if (shards > 1) m.accessNote = "Split into " + shards + " files.";
  add(ctx, m);
}

// ---------- generic bounded walk for GGUF ----------

/** Walks a folder for .gguf files (shards grouped, mmproj projector files skipped). */
export async function walkGguf(ctx: DiskContext, root: string, owner: string, ownerName: string, runtime: string | null): Promise<void> {
  if (!(await exists(root))) return;
  if (runtime !== null) ctx.presentRuntimes.add(runtime);
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    if (out(ctx)) return;
    const { dir, depth } = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    const shardGroups = new Map<string, { file: string; size: number; n: number }>();
    for (const e of entries) {
      ctx.visited++;
      if (ctx.visited >= ctx.maxEntries) { ctx.hit.entries = true; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth + 1 <= ctx.maxDepth && !SKIP_DIRS.has(e.name.toLowerCase())) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!/\.gguf$/i.test(e.name) || /^mmproj/i.test(e.name)) continue;
      const key = path.resolve(full).toLowerCase();
      if (ctx.seenPaths.has(key)) continue;
      let size: number;
      try { size = (await fs.stat(full)).size; } catch { continue; }
      if (size < 1_000_000) continue; // a stub or test fixture, not a model
      ctx.seenPaths.add(key);
      const shard = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(e.name);
      if (shard !== null) {
        const g = shardGroups.get(shard[1]!) ?? { file: full, size: 0, n: 0 };
        g.size += size; g.n++;
        if (shard[2] === "00001") g.file = full;
        shardGroups.set(shard[1]!, g);
        continue;
      }
      const rel = path.relative(root, dir).split(path.sep).filter((p) => p !== "").slice(0, 2).join("/");
      await ggufEntry(ctx, owner, ownerName, full, size, runtime === "lmstudio" ? rel : "");
    }
    for (const g of shardGroups.values()) await ggufEntry(ctx, owner, ownerName, g.file, g.size, "", g.n);
  }
}

// ---------- Ollama ----------

interface OllamaManifest { config?: { digest?: string }; layers?: Array<{ mediaType?: string; digest?: string; size?: number }> }

export async function scanOllamaDisk(ctx: DiskContext): Promise<void> {
  const dir = ctx.env.OLLAMA_MODELS !== undefined && ctx.env.OLLAMA_MODELS !== "" ? ctx.env.OLLAMA_MODELS : path.join(ctx.home, ".ollama", "models");
  const manifests = path.join(dir, "manifests");
  if (await exists(dir)) ctx.presentRuntimes.add("ollama");
  if (!(await exists(manifests))) return;
  const stack: Array<{ dir: string; parts: string[] }> = [{ dir: manifests, parts: [] }];
  while (stack.length > 0) {
    if (out(ctx)) return;
    const cur = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try { entries = await fs.readdir(cur.dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      ctx.visited++;
      if (e.isDirectory()) { if (cur.parts.length < 4) stack.push({ dir: path.join(cur.dir, e.name), parts: [...cur.parts, e.name] }); continue; }
      if (cur.parts.length < 3) continue;
      const parts = [...cur.parts];
      const tag = e.name;
      const host = parts[0]!;
      const name = parts.slice(2).join("/");
      const ns = parts[1]!;
      const id = (host === "registry.ollama.ai" ? (ns === "library" ? "" : ns + "/") : host + "/" + ns + "/") + name + ":" + tag;
      let man: OllamaManifest;
      try {
        const file = path.join(cur.dir, e.name);
        if ((await fs.stat(file)).size > 256 * 1024) continue;
        man = JSON.parse(await fs.readFile(file, "utf-8")) as OllamaManifest;
      } catch { continue; }
      const weights = (man.layers ?? []).filter((l) => /image\.(model|projector|adapter)$/.test(l.mediaType ?? ""));
      const modelLayer = (man.layers ?? []).find((l) => /image\.model$/.test(l.mediaType ?? ""));
      const size = weights.reduce((a, l) => a + (typeof l.size === "number" ? l.size : 0), 0);
      const m = blank("ollama", "Ollama", id, id, path.join(dir, "blobs"));
      m.sizeBytes = size > 0 ? size : null;
      m.format = "ollama-blob";
      m.blobId = modelLayer?.digest !== undefined ? "ollama:" + modelLayer.digest : null;
      m.diskPath = modelLayer?.digest !== undefined ? path.join(dir, "blobs", modelLayer.digest.replace(":", "-")) : path.join(dir, "blobs");
      // The config blob is a few hundred bytes of JSON: family, parameter size, quantisation, capabilities.
      const cfg = man.config?.digest;
      if (cfg !== undefined && /^sha256:[a-f0-9]{64}$/.test(cfg)) {
        try {
          const f = path.join(dir, "blobs", cfg.replace(":", "-"));
          if ((await fs.stat(f)).size <= 64 * 1024) {
            const c = JSON.parse(await fs.readFile(f, "utf-8")) as { model_format?: string; model_type?: string; file_type?: string; capabilities?: string[] };
            if (c.model_format === "gguf") m.format = "gguf";
            m.parameterSize = typeof c.model_type === "string" ? c.model_type : m.parameterSize;
            m.quantization = typeof c.file_type === "string" ? c.file_type.toUpperCase() : m.quantization;
            if (Array.isArray(c.capabilities)) {
              m.toolCalling = c.capabilities.includes("tools");
              m.vision = c.capabilities.includes("vision");
              m.reasoning = c.capabilities.includes("thinking");
              if (c.capabilities.includes("embedding") && !c.capabilities.includes("completion")) m.purpose = "embedding";
            }
          }
        } catch { /* config is optional */ }
      }
      add(ctx, m);
    }
  }
}

// ---------- Hugging Face hub cache ----------

const WEIGHT = /\.(gguf|safetensors|onnx|bin|pt|pth)$/i;

export async function scanHfCache(ctx: DiskContext): Promise<void> {
  const hub = ctx.env.HF_HUB_CACHE ?? ctx.env.HUGGINGFACE_HUB_CACHE ?? (ctx.env.HF_HOME !== undefined && ctx.env.HF_HOME !== "" ? path.join(ctx.env.HF_HOME, "hub") : path.join(ctx.home, ".cache", "huggingface", "hub"));
  let repos: string[];
  try { repos = (await fs.readdir(hub)).filter((n) => n.startsWith("models--")); } catch { return; }
  for (const repo of repos) {
    if (out(ctx)) return;
    const repoId = repo.slice("models--".length).replace(/--/g, "/");
    const snaps = path.join(hub, repo, "snapshots");
    let snapNames: string[];
    try { snapNames = await fs.readdir(snaps); } catch { continue; }
    // The newest snapshot is the one in use.
    let newest: { dir: string; t: number } | null = null;
    for (const s of snapNames) {
      try { const t = (await fs.stat(path.join(snaps, s))).mtimeMs; if (newest === null || t > newest.t) newest = { dir: path.join(snaps, s), t }; } catch { /* gone */ }
    }
    if (newest === null) continue;
    const files: Array<{ rel: string; full: string; size: number; blob: string }> = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir: newest.dir, depth: 0 }];
    while (stack.length > 0 && files.length < 400) {
      const cur = stack.pop()!;
      let entries: import("node:fs").Dirent[];
      try { entries = await fs.readdir(cur.dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        ctx.visited++;
        const full = path.join(cur.dir, e.name);
        if (e.isDirectory()) { if (cur.depth < 3) stack.push({ dir: full, depth: cur.depth + 1 }); continue; }
        if (!WEIGHT.test(e.name)) continue;
        try {
          const st = await fs.stat(full); // follows the symlink into blobs/
          const real = await fs.realpath(full).catch(() => full);
          files.push({ rel: path.relative(newest.dir, full), full, size: st.size, blob: "hf:" + path.basename(real).toLowerCase() });
        } catch { /* dangling link */ }
      }
    }
    if (files.length === 0) continue;
    const ggufs = files.filter((f) => /\.gguf$/i.test(f.rel) && !/mmproj/i.test(f.rel));
    if (ggufs.length > 0) {
      const shardGroups = new Map<string, typeof ggufs>();
      for (const f of ggufs) {
        const key = f.rel.replace(/-\d{5}-of-\d{5}\.gguf$/i, ".gguf");
        shardGroups.set(key, [...(shardGroups.get(key) ?? []), f]);
      }
      for (const [key, group] of shardGroups) {
        const first = group[0]!;
        const base = path.basename(key).replace(/\.gguf$/i, "");
        const m = blank("huggingface", "Hugging Face cache", repoId + "/" + base, base, first.full);
        m.sizeBytes = group.reduce((a, f) => a + f.size, 0);
        m.format = "gguf";
        m.blobId = first.blob;
        m.parameterSize = m.parameterSize ?? paramsFromName(repoId)?.label ?? null;
        const h = await readHeader(first.full);
        if (h !== null) { m.contextWindow = h.contextLength ?? null; m.quantization = m.quantization ?? h.quant ?? null; m.parameterSize = m.parameterSize ?? h.sizeLabel ?? null; }
        add(ctx, m);
      }
      continue;
    }
    const st = files.filter((f) => /\.safetensors$/i.test(f.rel));
    const onnx = files.filter((f) => /\.onnx$/i.test(f.rel));
    const pick = st.length > 0 ? st : onnx.length > 0 ? onnx : files;
    const m = blank("huggingface", "Hugging Face cache", repoId, repoId, path.dirname(pick[0]!.full));
    m.sizeBytes = pick.reduce((a, f) => a + f.size, 0);
    m.format = st.length > 0 ? "safetensors" : onnx.length > 0 ? "onnx" : "other";
    m.blobId = "hf:" + repoId.toLowerCase();
    let purpose: Purpose = purposeFromName(repoId);
    try {
      const cfgFile = path.join(newest.dir, "config.json");
      if ((await fs.stat(cfgFile)).size <= 1_000_000) {
        const c = JSON.parse(await fs.readFile(cfgFile, "utf-8")) as { max_position_embeddings?: number; text_config?: { max_position_embeddings?: number }; architectures?: string[] };
        m.contextWindow = c.max_position_embeddings ?? c.text_config?.max_position_embeddings ?? null;
        const archs = (c.architectures ?? []).join(" ");
        if (/CausalLM|ConditionalGeneration|LMHead/i.test(archs) && purpose === "unknown") purpose = "chat";
        if (/Whisper|Wav2Vec/i.test(archs)) purpose = "speech";
        if (/Bert|Embed|Sentence/i.test(archs) && !/CausalLM/i.test(archs)) purpose = purpose === "unknown" ? "embedding" : purpose;
      }
    } catch { /* no config */ }
    m.purpose = purpose === "unknown" ? "unknown" : purpose;
    add(ctx, m);
  }
}

// ---------- the folders ----------

export async function scanDisk(ctx: DiskContext, extraDirs: string[]): Promise<void> {
  const h = ctx.home;
  const local = ctx.env.LOCALAPPDATA ?? path.join(h, "AppData", "Local");
  const roaming = ctx.env.APPDATA ?? path.join(h, "AppData", "Roaming");
  await scanOllamaDisk(ctx);
  await walkGguf(ctx, path.join(h, ".lmstudio", "models"), "lmstudio", "LM Studio", "lmstudio");
  await walkGguf(ctx, path.join(h, ".cache", "lm-studio", "models"), "lmstudio", "LM Studio", "lmstudio");
  await scanHfCache(ctx);
  await walkGguf(ctx, path.join(local, "nomic.ai", "GPT4All"), "gpt4all", "GPT4All", "gpt4all");
  await walkGguf(ctx, path.join(h, ".local", "share", "nomic.ai", "GPT4All"), "gpt4all", "GPT4All", "gpt4all");
  for (const jan of [path.join(roaming, "Jan", "data"), path.join(h, "jan"), path.join(h, "jan", "data")]) await walkGguf(ctx, jan, "jan", "Jan", "jan");
  await walkGguf(ctx, path.join(local, "llama.cpp"), "llamacpp", "llama.cpp", null);
  const loose = [path.join(h, "Downloads"), path.join(h, "Documents"), path.join(h, "Desktop"), path.join(h, "models"), path.join(h, "ai"), path.join(h, "llama.cpp"), path.join(h, "llamafile"), path.join(h, "koboldcpp"), path.join(h, "text-generation-webui", "models"), ...(process.platform === "win32" ? ["C:\\models", "D:\\models"] : []), ...extraDirs];
  for (const dir of loose) await walkGguf(ctx, dir, "gguf-files", "GGUF files", null);
  if (ctx.hit.models) ctx.warnings.push("Stopped after " + ctx.maxModels + " model files on disk; there may be more.");
  if (ctx.hit.entries) ctx.warnings.push("Stopped after looking at " + ctx.maxEntries + " folder entries; there may be more model files.");
  if (ctx.hit.time) ctx.warnings.push("The disk scan ran out of time; the file list may be incomplete.");
}
