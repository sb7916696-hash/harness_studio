/** Facts a model's name states: parameter size, quantisation, purpose, a canonical id for dedupe, memory fit. */
import type { FitVerdict, MachineFacts, Purpose } from "./types.js";

const QUANT = /(?:^|[-_. ])((?:i?q[1-8](?:_[a-z0-9]+)*)|(?:bf16|fp16|f16|f32|fp8|int8|int4|mxfp4|nvfp4)|(?:[2-8]bit)|(?:[2-8]-bit))(?=$|[-_. ])/i;

export function quantFromName(name: string): string | null {
  const m = QUANT.exec(name.replace(/\.gguf$/i, ""));
  return m === null ? null : m[1]!.toUpperCase();
}

/** "7.6B" style label and its number, from a name like qwen2.5-coder-7b-instruct or llama3.2:3b. */
export function paramsFromName(name: string): { label: string; b: number } | null {
  const m = /(?:^|[^a-z0-9.])(\d{1,4}(?:\.\d{1,2})?)\s*([bm])(?![a-z0-9])/i.exec(name.replace(/([a-z])(\d)/gi, "$1-$2").replace(/[:_/]/g, "-"));
  if (m === null) return null;
  const n = Number(m[1]);
  const b = m[2]!.toLowerCase() === "m" ? n / 1000 : n;
  if (!(b > 0) || b > 2000) return null;
  return { label: m[1] + m[2]!.toUpperCase(), b };
}

export function paramsFromLabel(label: string | null | undefined): number | null {
  if (typeof label !== "string") return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([bmk])/i.exec(label);
  if (m === null) return null;
  const n = Number(m[1]);
  const u = m[2]!.toLowerCase();
  return u === "b" ? n : u === "m" ? n / 1000 : n / 1_000_000;
}

export function purposeFromName(name: string): Purpose {
  const s = name.toLowerCase();
  if (/embed|bge-|nomic-bert|e5-|minilm|gte-|rerank|arctic-embed|mxbai|snowflake/.test(s)) return "embedding";
  if (/whisper|parakeet|wav2vec|tts|kokoro|piper|speech|asr|voxtral/.test(s)) return "speech";
  if (/stable-?diffusion|sdxl|flux|\bsd-?[0-9]|imagen|dall-?e|midjourney|controlnet|vae\b/.test(s)) return "image";
  return "unknown";
}

/**
 * The same model under different runtimes' names compares equal: org prefix, tag punctuation,
 * quantisation, "instruct", "gguf" and file extension are dropped.
 */
export function canonicalKey(name: string): string {
  let s = name.toLowerCase().replace(/\.(gguf|safetensors|bin)$/i, "");
  s = s.split("/").pop() ?? s;
  s = s.replace(/:latest$/, "");
  s = s.replace(/-0000\d-of-0000\d/g, "");
  s = s.replace(/[:_ ]/g, "-");
  s = s.replace(/(^|-)(i?q[1-8](?:-[a-z0-9]{1,3}){0,2}|bf16|fp16|f16|f32|fp8|int8|int4|mxfp4)(?=-|$)/g, "$1");
  s = s.replace(/(^|-)(gguf|instruct|chat|it|hf)(?=-|$)/g, "$1");
  return s.replace(/-+/g, "").trim();
}

const GB = 1024 ** 3;

/** Whether a model of this size can run here: GPU memory first, then system RAM (slower). */
export function fitFor(sizeBytes: number | null, machine: MachineFacts): { verdict: FitVerdict; note: string } {
  if (sizeBytes === null || sizeBytes <= 0) return { verdict: "unknown", note: "Size unknown, so fit cannot be checked." };
  const need = sizeBytes * 1.15 + 0.5 * GB; // weights + context cache and runtime overhead
  const gb = (n: number) => (n / GB).toFixed(1) + " GB";
  if (machine.vramBytes !== null && need <= machine.vramBytes * 0.92) return { verdict: "yes", note: "Needs about " + gb(need) + "; fits in GPU memory (" + gb(machine.vramBytes) + ")." };
  if (machine.ramTotalBytes === null) return { verdict: "unknown", note: "Needs about " + gb(need) + "; this computer's memory could not be read." };
  const gpuNote = machine.vramBytes !== null ? " Too big for GPU memory (" + gb(machine.vramBytes) + ")" : " No GPU memory size detected";
  if (need <= machine.ramTotalBytes * 0.6) return { verdict: "yes", note: "Needs about " + gb(need) + "; fits in RAM (" + gb(machine.ramTotalBytes) + ")." + gpuNote + ", so it runs on the CPU, slower." };
  if (need <= machine.ramTotalBytes * 0.9) return { verdict: "tight", note: "Needs about " + gb(need) + " of " + gb(machine.ramTotalBytes) + " RAM; it may run but other programs will slow down." };
  return { verdict: "no", note: "Needs about " + gb(need) + " but this computer has " + gb(machine.ramTotalBytes) + " RAM." };
}
