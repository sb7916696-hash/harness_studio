/** Turns raw findings into the report: merge, dedupe, access state, memory fit, summary, best coding models. */
import { canonicalKey, fitFor, paramsFromLabel, paramsFromName, purposeFromName } from "./names.js";
import { redactDeep } from "./redact.js";
import type { Partial_ } from "./runtimes.js";
import type { AccessState, AppModelInput, InventoryModel, InventorySummary, MachineFacts, Pick, RuntimeStatus, SourceKind } from "./types.js";

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llama.cpp", "llamacpp", "jan", "localai"]);

/** Models an already-discovered app reported (the model pool's list), mapped to the report's shape. */
export function appListed(models: AppModelInput[]): Partial_[] {
  return models.map((a): Partial_ => {
    const provider = a.modelId.includes("/") ? a.modelId.split("/")[0]! : null;
    const local = provider !== null && LOCAL_PROVIDERS.has(provider.toLowerCase());
    const name = a.label ?? a.modelId;
    let access: AccessState;
    let note: string;
    const appName = a.appName ?? a.appId;
    if (a.tested === "ok") [access, note] = ["ready", appName + " answered a test prompt with it."];
    else if (a.tested === "failed" && /server isn't running|not running|ECONNREFUSED/i.test(a.failedReason ?? "")) [access, note] = ["runtime-not-running", "Start the local server " + appName + " uses for it."];
    else if (a.tested === "failed" || a.access === "login") [access, note] = ["needs-login", "Open " + appName + " and sign in once; its models then work."];
    else if (a.access === "paid" || a.access === "unknown") [access, note] = ["needs-login", appName + " lists it with a price or none given; allow paid use or add a key in " + appName + " before it is used."];
    else [access, note] = ["ready", appName + " lists it as free to use."];
    return {
      id: a.appId + "/" + a.modelId, modelId: a.modelId, name, source: "app-listed", alsoSeen: [], owner: a.appId, ownerName: appName, provider,
      location: null, diskPath: null, blobId: null, sizeBytes: null, format: local ? null : "remote", quantization: null, parameterSize: paramsFromName(a.modelId)?.label ?? null,
      contextWindow: a.contextWindow ?? null, toolCalling: a.tools ?? null, vision: null, reasoning: a.reasoning ?? null,
      purpose: purposeFromName(a.modelId) === "unknown" ? "chat" : purposeFromName(a.modelId), local, access, accessNote: note,
    };
  });
}

const norm = (s: string) => s.toLowerCase();
const SOURCE_RANK: Record<SourceKind, number> = { "local-runtime": 0, "on-disk-file": 1, "app-listed": 2, "app-config": 3 };

/** Fills what `into` lacks from `from`; a disk entry's file facts always win. */
function merge(into: Partial_, from: Partial_): void {
  if (!into.alsoSeen.includes(from.source) && from.source !== into.source) into.alsoSeen.push(from.source);
  for (const k of ["sizeBytes", "format", "quantization", "parameterSize", "contextWindow", "toolCalling", "vision", "reasoning", "provider", "location"] as const) {
    if (into[k] === null) (into as Record<string, unknown>)[k] = from[k];
  }
  if (from.source === "on-disk-file") { into.diskPath = from.diskPath; into.blobId = from.blobId ?? into.blobId; if (from.sizeBytes !== null) into.sizeBytes = from.sizeBytes; }
  else { into.location = into.location ?? from.location; }
  if (into.purpose === "unknown") into.purpose = from.purpose;
}

export interface BuildInput {
  runtimeModels: Partial_[];
  diskModels: Partial_[];
  configModels: Partial_[];
  appModels: Partial_[];
  runtimes: RuntimeStatus[];
  presentRuntimes: Set<string>;
  machine: MachineFacts;
}

const RUNNER_FOR: Record<string, string> = { gguf: "LM Studio, llama.cpp (llama-server -m <file>) or Ollama (ollama create with a Modelfile)", safetensors: "a runtime that reads Hugging Face weights (vLLM, transformers), or convert it to GGUF with llama.cpp's convert_hf_to_gguf.py to serve it from Ollama or LM Studio", onnx: "an ONNX runtime; none of the local chat runtimes here serves ONNX files", other: "a runtime that supports this format" };

export function buildModels(input: BuildInput): InventoryModel[] {
  const running = new Map(input.runtimes.map((r) => [r.id, r.running]));
  const nameOf = new Map(input.runtimes.map((r) => [r.id, r.name]));
  const byId = new Map<string, Partial_>();
  const put = (m: Partial_) => {
    const have = byId.get(m.id);
    if (have === undefined) byId.set(m.id, m);
    else if (SOURCE_RANK[m.source] < SOURCE_RANK[have.source]) { merge(m, have); byId.set(m.id, m); }
    else merge(have, m);
  };
  // Runtime-served models first; each absorbs the matching file on disk.
  const disk = [...input.diskModels];
  const taken = new Set<Partial_>();
  for (const r of input.runtimeModels) {
    const rKey = canonicalKey(r.modelId);
    const rQuant = r.quantization?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? null;
    const match = disk.find((d) => !taken.has(d) && d.owner === r.owner && (norm(d.modelId) === norm(r.modelId) || (canonicalKey(d.modelId) === rKey && (rQuant === null || d.quantization === null || d.quantization.toLowerCase().replace(/[^a-z0-9]/g, "") === rQuant))));
    if (match !== undefined) { taken.add(match); merge(r, match); }
    put(r);
  }
  for (const d of disk) {
    if (taken.has(d)) continue;
    const runtimeKnown = input.runtimes.some((r) => r.id === d.owner);
    const up = running.get(d.owner) === true;
    const installed = input.presentRuntimes.has(d.owner);
    if (runtimeKnown && up) { d.access = "file-only-not-served"; d.accessNote = (nameOf.get(d.owner) ?? d.owner) + " is running but does not list this file; it may need importing or a rescan in " + (nameOf.get(d.owner) ?? d.owner) + "."; }
    else if (runtimeKnown && installed) { d.access = "runtime-not-running"; d.accessNote = "Start " + (nameOf.get(d.owner) ?? d.owner) + "; it then serves this model."; }
    else { d.access = "file-only-not-served"; d.accessNote = "Nothing serves this file now. Run it with " + (RUNNER_FOR[d.format ?? "other"] ?? RUNNER_FOR.other!) + "."; }
    put(d);
  }
  for (const c of input.configModels) put(c);
  for (const a of input.appModels) put(a);

  const out: InventoryModel[] = [];
  for (const m of byId.values()) {
    const fit = m.local ? fitFor(m.sizeBytes, input.machine) : { verdict: "not-applicable" as const, note: "Runs on the provider's servers, not on this computer." };
    out.push({ ...m, fitsThisMachine: fit.verdict, fitNote: fit.note });
  }
  // Cross-runtime duplicates: the same model as a served or file entry under two or more owners.
  const groups = new Map<string, InventoryModel[]>();
  for (const m of out) {
    if (!m.local || (m.source !== "local-runtime" && m.source !== "on-disk-file") || m.purpose === "embedding") continue;
    const key = canonicalKey(m.name);
    if (key === "") continue;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const [key, list] of groups) if (new Set(list.map((m) => m.owner)).size >= 2) for (const m of list) m.duplicateGroup = key;
  return out.sort((a, b) => Number(b.local) - Number(a.local) || a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name));
}

// ---------- best local models for coding ----------

export const CODING_RULES = [
  "Only chat models that run on this computer (served now or a file on disk) and fit its memory.",
  "+30 when the name says it is a coding model (coder, code, devstral, codestral, starcoder, codellama).",
  "+10 for a family with a strong coding record (qwen2.5/3, llama3.x, gpt-oss, deepseek, gemma3, phi4, mistral).",
  "+1 per billion parameters, up to 32 (bigger is better until the memory limit).",
  "+10 when tool calling is stated, since the harness needs it; -5 when it is stated as absent.",
  "+15 when it is ready now; +5 for a context window of 32k or more; -10 for 2-3 bit quantisation; -20 when it only fits tightly.",
  "Confidence is high when size, tool support and a coding name are all known, medium when the parameter count is known, low otherwise.",
];

export function bestForCoding(models: InventoryModel[]): Pick[] {
  const picks: Pick[] = [];
  for (const m of models) {
    if (!m.local || m.purpose !== "chat" || (m.fitsThisMachine !== "yes" && m.fitsThisMachine !== "tight")) continue;
    if (m.source === "app-config" || m.source === "app-listed") { if (m.access !== "ready") continue; }
    const why: string[] = [];
    let score = 0;
    const text = m.name + " " + m.modelId;
    if (/coder|codestral|devstral|starcoder|codellama|codegemma|(^|[-_/:])code([-_:]|$)/i.test(text)) { score += 30; why.push("a coding model"); }
    if (/qwen-?[23]|llama-?3|gpt-?oss|deepseek|gemma-?3|phi-?4|mistral|devstral/i.test(text)) { score += 10; why.push("strong family"); }
    const b = paramsFromLabel(m.parameterSize) ?? paramsFromName(text)?.b ?? null;
    if (b !== null) { score += Math.min(b, 32); why.push(m.parameterSize ?? b + "B parameters"); }
    if (m.toolCalling === true) { score += 10; why.push("tool calling"); } else if (m.toolCalling === false) { score -= 5; why.push("no tool calling"); }
    if (m.access === "ready") { score += 15; why.push("ready now"); } else why.push(m.access === "runtime-not-running" ? "start its runtime first" : "not served yet");
    if ((m.contextWindow ?? 0) >= 32_000) { score += 5; why.push("context " + Math.round((m.contextWindow ?? 0) / 1000) + "k"); }
    if (/^i?q[23]/i.test(m.quantization ?? "")) { score -= 10; why.push("low-bit quantisation"); }
    if (m.fitsThisMachine === "tight") { score -= 20; why.push("fits only tightly"); }
    const coder = /coder|codestral|devstral|starcoder|codellama/i.test(text);
    const confidence: Pick["confidence"] = b !== null && m.toolCalling !== null && coder ? "high" : b !== null ? "medium" : "low";
    picks.push({ id: m.id, name: m.name, owner: m.owner, score: Math.round(score), confidence, why });
  }
  // The same model seen twice (a served model and a copy elsewhere) is listed once, at its best score.
  const seen = new Set<string>();
  return picks.sort((a, b) => b.score - a.score).filter((p) => { const k = canonicalKey(p.name); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 5);
}

// ---------- summary ----------

export function summarise(models: InventoryModel[], machine: MachineFacts, runtimes: RuntimeStatus[]): InventorySummary {
  const bySource: Record<SourceKind, number> = { "app-listed": 0, "local-runtime": 0, "on-disk-file": 0, "app-config": 0 };
  const byAccess: Record<AccessState, number> = { ready: 0, "needs-login": 0, "runtime-not-running": 0, "file-only-not-served": 0 };
  const byOwner: Record<string, number> = {};
  const blobs = new Map<string, number>();
  for (const m of models) {
    bySource[m.source]++;
    byAccess[m.access]++;
    byOwner[m.owner] = (byOwner[m.owner] ?? 0) + 1;
    if (m.diskPath !== null && m.sizeBytes !== null) blobs.set(m.blobId ?? "path:" + m.diskPath, m.sizeBytes);
  }
  const diskBytes = [...blobs.values()].reduce((a, b) => a + b, 0);
  const ready = models.filter((m) => m.access === "ready");
  const stepGroups = new Map<string, { owner: string; ownerName: string; access: AccessState; count: number; step: string; examples: string[] }>();
  for (const m of models) {
    if (m.access !== "needs-login" && m.access !== "runtime-not-running") continue;
    const key = m.owner + "|" + m.access;
    const g = stepGroups.get(key) ?? { owner: m.owner, ownerName: m.ownerName, access: m.access, count: 0, step: m.accessNote, examples: [] };
    g.count++;
    if (g.examples.length < 3) g.examples.push(m.name);
    stepGroups.set(key, g);
  }
  const files = models.filter((m) => m.source === "on-disk-file" && m.access !== "ready").map((m) => ({ id: m.id, name: m.name, path: m.diskPath, sizeBytes: m.sizeBytes, suggestion: m.accessNote }));
  const dupGroups = new Map<string, InventoryModel[]>();
  for (const m of models) if (m.duplicateGroup !== undefined) dupGroups.set(m.duplicateGroup, [...(dupGroups.get(m.duplicateGroup) ?? []), m]);
  const duplicates = [...dupGroups].map(([group, list]) => {
    const distinct = new Map<string, number>();
    for (const m of list) if (m.diskPath !== null && m.sizeBytes !== null) distinct.set(m.blobId ?? m.diskPath, m.sizeBytes);
    const sizes = [...distinct.values()];
    return { group, names: [...new Set(list.map((m) => m.name))], owners: [...new Set(list.map((m) => m.owner))], wastedBytes: sizes.length > 1 ? sizes.reduce((a, b) => a + b, 0) - Math.max(...sizes) : 0 };
  });
  const picks = bestForCoding(models);
  const local = models.filter((m) => m.local).length;
  const up = runtimes.filter((r) => r.running).map((r) => r.name);
  const gb = (n: number) => (n / 1024 ** 3).toFixed(1) + " GB";
  const headline =
    "This computer can reach " + models.length + " models: " + local + " run locally and " + (models.length - local) + " are hosted. " +
    ready.length + " are ready now. " +
    (up.length > 0 ? "Local runtimes running: " + up.join(", ") + ". " : "No local model runtime is running. ") +
    (bySource["on-disk-file"] > 0 ? bySource["on-disk-file"] + " model files on disk take " + gb(diskBytes) + "; " + files.length + " of them are not served by anything running. " : "No model files were found on disk. ") +
    (machine.ramTotalBytes !== null ? "Memory: " + gb(machine.ramTotalBytes) + " RAM" + (machine.vramBytes !== null ? ", " + gb(machine.vramBytes) + " GPU memory" : ", GPU memory unknown") + ". " : "") +
    (picks.length > 0 ? "Best local coding model that fits: " + picks[0]!.name + "." : "No local model that fits this machine was found for coding.");
  return {
    headline,
    totals: { models: models.length, local, hosted: models.length - local, bySource, byAccess, byOwner, diskBytes },
    readyNow: ready.slice(0, 60).map((m) => ({ id: m.id, name: m.name, owner: m.owner, local: m.local })),
    readyNowCount: ready.length,
    needsStep: [...stepGroups.values()].sort((a, b) => b.count - a.count),
    filesNoRuntimeServes: files,
    duplicates,
    bestForCoding: { rules: CODING_RULES, picks },
  };
}

/** Final pass: every string scrubbed, any credential-named property dropped. */
export const finalise = <T>(value: T): T => redactDeep(value);
