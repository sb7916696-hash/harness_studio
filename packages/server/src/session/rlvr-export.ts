/**
 * RLVR dataset export: turns the stored task / attempt / trajectory / reward records into versioned JSONL training data.
 * Schema and rules: docs/engineering/RLVR_DATASET_SCHEMA.md. Pure functions plus one writer; it never trains, never reads
 * anything but the harness data files (read-only through loadProgressInputs) and writes only to the directory it is given.
 *
 * Row kinds (all carry `request`, the redacted prompt, so a leak check can compare it with the evaluation set):
 *   routing_sft   chat-format prompt/response pair: request -> {intent, level, app} of a decision that the harness VERIFIED (pass, guard clear).
 *   reward        one row per attempt with its verifiable reward, components and group-relative advantage (RLVR / GRPO input).
 *   preference    chosen/rejected pair for the same prompt, ordered by verifiable reward (DPO / reward-model input).
 * Tool-call formatting SFT rows cannot come from the stored records (actions keep a name and a short summary, never arguments);
 * they are generated from the hand-labelled evaluation DEV items by scripts/rlvr/build_toolcall_sft.py.
 *
 * Splits are deterministic and leak-free by construction: rows are grouped by connected component of (task id, prompt hash), the group is
 * hashed with a salt, and the whole group lands in one split. A trajectory flagged heldout (or matching a held-out evaluation request)
 * forces its whole group into the held-out split; held-out rows are written to their own files and are evaluation-only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyIntent, hashPrompt } from "../outcomes/index.js";
import type { Outcome } from "../outcomes/types.js";
import {
  groupAdvantages, insideGitRepo, loadProgressInputs, protectedViolations, writeJsonl, type Trajectory,
} from "../rlvr/index.js";
import { scrubString } from "../inventory/redact.js";
import { globalRedactor } from "../vault/redactor.js";
import type { TaskRecord } from "./task-state.js";

export const EXPORT_SCHEMA = "rlvr-export/1" as const;
export type ExportSplit = "train" | "dev" | "heldout";
export type ExportKind = "routing_sft" | "reward" | "preference";
export const SPLITS: readonly ExportSplit[] = ["train", "dev", "heldout"];
export const KINDS: readonly ExportKind[] = ["routing_sft", "reward", "preference"];

export const ROUTING_SYSTEM_PROMPT =
  "You are the routing brain of a coding harness. Read the user's request and decide its intent, the difficulty level and which application should handle it. Reply with one JSON object and nothing else.";
const INFRA_CLASSES = new Set(["quota", "auth", "busy", "network", "timeout", "no-way-in"]);

/* ------------------------------------------------------------- redaction */

export type RedactionCounts = Record<string, number>;

const RULES: Array<[string, RegExp, string]> = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<PRIVATE_KEY>"],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/g, "<SECRET>"],
  ["secret-assignment", /\b(api[_-]?key|secret|token|passw(?:or)?d|pwd|authorization|client[_-]?secret)\b(\s*[:=]\s*)["']?[^\s"',;]{6,}["']?/gi, "$1$2<SECRET>"],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "<EMAIL>"],
  ["home-path", /(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'<>|]+/gi, "<HOME>"],
  ["windows-path", /\b[A-Za-z]:\\(?:[^\\\s"'<>|:*?]+\\)+([^\\\s"'<>|:*?]*)/g, "<PATH>/$1"],
  ["unix-path", /(?<![\w.:/-])\/(?:[\w.@-]+\/){2,}([\w.@-]*)/g, "<PATH>/$1"],
  ["ip", /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<IP>"],
  ["long-token", /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, "<TOKEN>"],
];

export class ExportRedactor {
  readonly counts: RedactionCounts = {};
  private bump(kind: string, n: number): void { if (n > 0) this.counts[kind] = (this.counts[kind] ?? 0) + n; }

  /** Vault redactor + secret shapes first (they know the real secrets and well-known token shapes), then the export rules. */
  redact(text: string): string {
    let out = text;
    const before = (out.match(/\[REDACTED\]|\[redacted\]/gi) ?? []).length;
    out = scrubString(globalRedactor.redact(out));
    this.bump("secret-shape", (out.match(/\[REDACTED\]|\[redacted\]/gi) ?? []).length - before);
    for (const [kind, re, rep] of RULES) {
      let hits = 0;
      out = out.replace(re, (...m: unknown[]) => {
        hits++;
        // honour $1/$2 group references in the replacement
        return rep.replace(/\$(\d)/g, (_x, i: string) => String(m[Number(i)] ?? ""));
      });
      this.bump(kind, hits);
    }
    return out;
  }
}

/* ----------------------------------------------------- text similarity (eval decontamination) */

export const normaliseText = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const tokenSet = (s: string): Set<string> => new Set(normaliseText(s).split(" ").filter(Boolean));
export function jaccard(a: string, b: string): number {
  const x = tokenSet(a), y = tokenSet(b);
  if (x.size === 0 || y.size === 0) return 0;
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / (x.size + y.size - inter);
}
export const NEAR_DUPLICATE = 0.85;

/* ------------------------------------------------------------------ types */

export interface ExportOptions {
  /** Changing the salt changes the split (a new "experiment"); keep it fixed to reproduce a dataset. */
  salt?: string;
  devFraction?: number;
  heldoutFraction?: number;
  /** Requests of the held-out evaluation items; any episode whose request matches is dropped (never trained on, never exported). */
  evalRequests?: readonly string[];
  /** Keep quota/auth/busy/network/timeout failures in the reward rows (default false: they are not the model's fault). */
  includeInfra?: boolean;
  /** Smallest reward gap for a preference pair (default 0.2). */
  minMargin?: number;
  /** Free-text label that goes into the manifest: "real", "mock" (fixtures) or anything honest. Default "unlabelled". */
  origin?: string;
  /** Epoch ms for the manifest timestamp (tests pin it; the dataset id never depends on it). */
  now?: number;
}

export interface Episode {
  id: string;
  source: "trajectory" | "task_state";
  taskId: string;
  promptHash: string;
  request: string | null;
  app: string;
  model: string | null;
  level: string | null;
  intent: string;
  verdict: "pass" | "fail" | "unverified";
  verifiedPass: boolean;
  guardTripped: boolean;
  guardReasons: string[];
  errorClass: string | null;
  infra: boolean;
  reward: number | null;
  components: Trajectory["reward"]["components"] | null;
  forcedHeldout: boolean;
  startedAt: number;
}

export interface ExportRow {
  schema: typeof EXPORT_SCHEMA;
  kind: ExportKind;
  id: string;
  split: ExportSplit;
  /** Opaque hash of the leak-free group this row belongs to (task ids are not exported). */
  group: string;
  source: Episode["source"];
  request: string;
  [k: string]: unknown;
}

export interface ExportReport {
  schema: typeof EXPORT_SCHEMA;
  datasetId: string;
  generatedAt: string;
  origin: string;
  options: Required<Pick<ExportOptions, "salt" | "devFraction" | "heldoutFraction" | "minMargin" | "includeInfra">> & { evalRequests: number };
  source: { outcomes: number; tasks: number; trajectories: number };
  ledger: { verifiedPass: number; fail: number; infraFail: number; unverifiedPass: number };
  episodes: { total: number; fromTrajectories: number; fromTasks: number; withRequestText: number; verifiedPass: number; guardTripped: number; infra: number };
  groups: Record<ExportSplit, number>;
  rows: Record<ExportKind, Record<ExportSplit, number>>;
  dropped: Record<string, number>;
  redaction: RedactionCounts;
  files: Array<{ name: string; kind: ExportKind; split: ExportSplit; rows: number; sha256: string }>;
  warnings: string[];
}

export interface ExportResult {
  report: ExportReport;
  /** file name -> rows, only non-empty files. */
  files: Map<string, ExportRow[]>;
}

/* -------------------------------------------------------------- utilities */

const sha = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const short = (s: string): string => sha(s).slice(0, 16);
const levelOfComplexity = (c: string): string | null => (/^(low|easy)$/i.test(c) ? "easy" : /^med/i.test(c) ? "medium" : /^(high|hard)$/i.test(c) ? "hard" : null);

class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    let cur = x;
    for (;;) {
      const p = this.parent.get(cur);
      if (p === undefined) { this.parent.set(cur, cur); return cur; }
      if (p === cur) break;
      cur = p;
    }
    // path compression
    let n = x;
    while (n !== cur) { const next = this.parent.get(n)!; this.parent.set(n, cur); n = next; }
    return cur;
  }
  union(a: string, b: string): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    // smaller string is the root so the root (and thus the split) never depends on insertion order
    if (ra < rb) this.parent.set(rb, ra); else this.parent.set(ra, rb);
  }
}

export function splitOfGroup(root: string, o: { salt: string; devFraction: number; heldoutFraction: number }): ExportSplit {
  const u = parseInt(sha(o.salt + "|" + root).slice(0, 8), 16) / 0x1_0000_0000;
  return u < o.heldoutFraction ? "heldout" : u < o.heldoutFraction + o.devFraction ? "dev" : "train";
}

/* --------------------------------------------------------------- episodes */

export function collectEpisodes(inputs: { tasks: readonly TaskRecord[]; trajectories: readonly Trajectory[] }): Episode[] {
  const reqByTask = new Map(inputs.tasks.map((t) => [t.taskId, t.request]));
  const out: Episode[] = [];
  const seenTask = new Set<string>();
  for (const t of inputs.trajectories) {
    seenTask.add(t.taskId);
    const request = t.promptText ?? reqByTask.get(t.taskId) ?? null;
    const v = t.verification;
    const verdict = v.status === "pass" ? "pass" : v.status === "fail" ? "fail" : "unverified";
    const verifiedPass = verdict === "pass" && v.source === "harness" && v.ran && !t.reward.guard.tripped && t.reward.components.outcome === 1;
    out.push({
      id: t.trajectoryId, source: "trajectory", taskId: t.taskId, promptHash: t.promptHash, request, app: t.decision.app, model: t.decision.model,
      level: t.decision.level, intent: t.decision.intent, verdict, verifiedPass, guardTripped: t.reward.guard.tripped, guardReasons: t.reward.guard.reasons,
      errorClass: v.errorClass ?? null, infra: INFRA_CLASSES.has(v.errorClass ?? ""), reward: t.reward.total, components: t.reward.components,
      forcedHeldout: t.split === "heldout", startedAt: t.startedAt,
    });
  }
  // Tasks without a trajectory: only a harness-verified final pass is usable, as a weaker label (no reward record).
  for (const task of inputs.tasks) {
    if (seenTask.has(task.taskId)) continue;
    const fv = task.finalVerification;
    if (fv === null || fv.status !== "pass") continue;
    const done = [...task.attempts].reverse().find((a) => a.state === "COMPLETED" && a.app !== "router");
    if (done === undefined) continue;
    const violations = protectedViolations(task.fileChanges.map((f) => ({ path: f.path, status: f.status })));
    out.push({
      id: "task:" + task.taskId, source: "task_state", taskId: task.taskId, promptHash: hashPrompt(task.request), request: task.request, app: done.app, model: done.model,
      level: levelOfComplexity(task.complexity), intent: classifyIntent(task.request), verdict: "pass", verifiedPass: violations.length === 0,
      guardTripped: violations.length > 0, guardReasons: violations.length > 0 ? ["tests-modified"] : [], errorClass: null, infra: false, reward: null, components: null,
      forcedHeldout: false, startedAt: task.createdAt,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const targetJson = (e: Pick<Episode, "intent" | "level" | "app">): string => JSON.stringify({ intent: e.intent, ...(e.level !== null ? { level: e.level } : {}), app: e.app });
const promptMessages = (request: string) => [
  { role: "system", content: ROUTING_SYSTEM_PROMPT },
  { role: "user", content: "Request:\n" + request },
];

/* ----------------------------------------------------------------- export */

export function buildExport(inputs: { outcomes: readonly Outcome[]; tasks: readonly TaskRecord[]; trajectories: readonly Trajectory[] }, opts: ExportOptions = {}): ExportResult {
  const o = {
    salt: opts.salt ?? "rlvr-export-v1", devFraction: opts.devFraction ?? 0.1, heldoutFraction: opts.heldoutFraction ?? 0.1,
    minMargin: opts.minMargin ?? 0.2, includeInfra: opts.includeInfra === true,
  };
  if (o.devFraction < 0 || o.heldoutFraction < 0 || o.devFraction + o.heldoutFraction >= 1) throw new Error("rlvr-export: devFraction + heldoutFraction must be in [0, 1)");
  const red = new ExportRedactor();
  const dropped: Record<string, number> = {};
  const drop = (why: string): void => { dropped[why] = (dropped[why] ?? 0) + 1; };

  const evalReq = (opts.evalRequests ?? []).map((r) => r);
  const episodes = collectEpisodes(inputs).filter((e) => {
    if (e.request !== null && evalReq.some((r) => normaliseText(r) === normaliseText(e.request!) || jaccard(r, e.request!) >= NEAR_DUPLICATE)) { drop("matches-held-out-eval-request"); return false; }
    return true;
  });

  // leak-free groups: connected components of (task id, prompt hash)
  const uf = new UnionFind();
  for (const e of episodes) uf.union("t:" + e.taskId, "p:" + e.promptHash);
  const forced = new Set<string>();
  for (const e of episodes) if (e.forcedHeldout) forced.add(uf.find("t:" + e.taskId));
  const groupOf = (e: Episode): { root: string; split: ExportSplit; id: string } => {
    const root = uf.find("t:" + e.taskId);
    return { root, split: forced.has(root) ? "heldout" : splitOfGroup(root, o), id: short("group|" + root) };
  };
  const groupSplits = new Map<string, ExportSplit>();
  for (const e of episodes) { const g = groupOf(e); groupSplits.set(g.root, g.split); }
  const groups: Record<ExportSplit, number> = { train: 0, dev: 0, heldout: 0 };
  for (const s of groupSplits.values()) groups[s]++;

  const rows: ExportRow[] = [];
  const seen = new Set<string>();
  const push = (r: ExportRow, dedupeKey: string): void => {
    if (seen.has(dedupeKey)) { drop("duplicate-row"); return; }
    seen.add(dedupeKey);
    rows.push(r);
  };

  // reward-row advantages: group-relative over attempts at the same prompt (mean-centred, as groups.ts default)
  const usable = episodes.filter((e) => e.source === "trajectory" && e.request !== null && e.reward !== null && (o.includeInfra || !e.infra));
  const byPrompt = new Map<string, Episode[]>();
  for (const e of usable) { const a = byPrompt.get(e.promptHash); if (a === undefined) byPrompt.set(e.promptHash, [e]); else a.push(e); }
  const advantage = new Map<string, number>();
  for (const list of byPrompt.values()) {
    if (list.length < 2) continue;
    const { advantages } = groupAdvantages(list.map((e) => (e.guardTripped ? 0 : e.reward!)));
    list.forEach((e, i) => advantage.set(e.id, advantages[i]!));
  }

  for (const e of episodes) {
    if (e.request === null) { drop("no-request-text"); continue; }
    const g = groupOf(e);
    const request = red.redact(e.request);
    const base = { schema: EXPORT_SCHEMA, split: g.split, group: g.id, source: e.source, request };
    // routing SFT: only verified passes, guard clear
    if (e.verifiedPass) {
      const response = targetJson(e);
      push({ ...base, kind: "routing_sft", id: short("sft|" + normaliseText(request) + "|" + response), messages: [...promptMessages(request), { role: "assistant", content: response }],
        label: { intent: e.intent, level: e.level, app: e.app, model: e.model }, verified: true, reward: e.reward }, "sft|" + normaliseText(request) + "|" + response);
    } else drop(e.guardTripped ? "guard-tripped" : "not-a-verified-pass");
    // reward rows: every non-infra attempt that has a recorded verifiable reward
    if (e.source === "trajectory" && e.reward !== null) {
      if (e.infra && !o.includeInfra) drop("infrastructure-failure");
      else push({ ...base, kind: "reward", id: short("rw|" + e.id), prompt_messages: promptMessages(request), response: targetJson(e), reward: e.guardTripped ? 0 : e.reward, components: e.components,
        verdict: e.verdict, verified: e.verifiedPass, guard_tripped: e.guardTripped, guard_reasons: e.guardReasons, error_class: e.errorClass, infra_failure: e.infra,
        advantage: advantage.get(e.id) ?? null }, "rw|" + e.id);
    }
  }

  // preference pairs: per prompt, best verified pass vs the lowest-reward attempt with a different decision and a margin
  for (const [, list] of byPrompt) {
    const ok = list.filter((e) => !e.guardTripped && e.request !== null);
    const best = [...ok].filter((e) => e.verifiedPass).sort((a, b) => b.reward! - a.reward! || a.id.localeCompare(b.id))[0];
    if (best === undefined) continue;
    const worst = [...ok].filter((e) => e.id !== best.id && targetJson(e) !== targetJson(best) && best.reward! - e.reward! >= o.minMargin).sort((a, b) => a.reward! - b.reward! || a.id.localeCompare(b.id))[0];
    if (worst === undefined) { drop("no-preference-pair"); continue; }
    const g = groupOf(best);
    const request = red.redact(best.request!);
    push({ schema: EXPORT_SCHEMA, kind: "preference", id: short("pf|" + best.id + "|" + worst.id), split: g.split, group: g.id, source: best.source, request,
      prompt_messages: promptMessages(request), chosen: targetJson(best), rejected: targetJson(worst), chosen_reward: best.reward, rejected_reward: worst.reward,
      margin: best.reward! - worst.reward!, rejected_verdict: worst.verdict, rejected_error_class: worst.errorClass }, "pf|" + best.id + "|" + worst.id);
  }

  rows.sort((a, b) => a.id.localeCompare(b.id));
  const files = new Map<string, ExportRow[]>();
  const counts = Object.fromEntries(KINDS.map((k) => [k, { train: 0, dev: 0, heldout: 0 }])) as ExportReport["rows"];
  for (const r of rows) {
    counts[r.kind][r.split]++;
    const name = r.kind + "." + r.split + ".jsonl";
    const a = files.get(name);
    if (a === undefined) files.set(name, [r]); else a.push(r);
  }
  const fileInfo = [...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, rs]) => {
    const [kind, split] = name.replace(/\.jsonl$/, "").split(".") as [ExportKind, ExportSplit];
    return { name, kind, split, rows: rs.length, sha256: sha(rs.map((r) => JSON.stringify(r)).join("\n") + "\n") };
  });

  const ledger = { verifiedPass: 0, fail: 0, infraFail: 0, unverifiedPass: 0 };
  for (const x of inputs.outcomes) {
    if (x.result === "pass") { if (x.verified === true) ledger.verifiedPass++; else ledger.unverifiedPass++; }
    else if (INFRA_CLASSES.has(x.errorClass)) ledger.infraFail++; else ledger.fail++;
  }
  const verifiedRows = counts.routing_sft.train + counts.routing_sft.dev + counts.routing_sft.heldout;
  const warnings: string[] = [];
  if (inputs.trajectories.length === 0) warnings.push("No trajectories: the live recorder (session/rlvr-hook.ts) has not written any yet, so reward and preference rows are empty. Only tasks with a verified final pass can produce routing_sft rows.");
  const noText = episodes.filter((e) => e.request === null).length;
  if (noText > 0) warnings.push(noText + " episode(s) have no prompt text (trajectories store a hash only unless the recorder opens with storePrompts, and the matching task record was not found), so they cannot become training rows.");
  if (ledger.infraFail > 0 && ledger.verifiedPass === 0) warnings.push("The outcome ledger holds only infrastructure failures (quota, rate limits) and no verified pass; nothing here is a model-quality signal.");
  if (verifiedRows < 1000) warnings.push("Only " + verifiedRows + " verified routing row(s); a supervised router needs on the order of 1,000-5,000 (docs/engineering/RLVR_TRAINING_READINESS.md). Treat this export as a pipeline check, not as training data.");
  if (counts.routing_sft.heldout + counts.reward.heldout + counts.preference.heldout > 0) warnings.push("heldout.* files are evaluation-only: never train on them.");

  const datasetId = short("dataset|" + EXPORT_SCHEMA + "|" + JSON.stringify(o) + "|" + fileInfo.map((f) => f.name + ":" + f.sha256).join(","));
  const report: ExportReport = {
    schema: EXPORT_SCHEMA, datasetId, generatedAt: new Date(opts.now ?? Date.now()).toISOString(), origin: opts.origin ?? "unlabelled",
    options: { ...o, evalRequests: evalReq.length },
    source: { outcomes: inputs.outcomes.length, tasks: inputs.tasks.length, trajectories: inputs.trajectories.length }, ledger,
    episodes: {
      total: episodes.length, fromTrajectories: episodes.filter((e) => e.source === "trajectory").length, fromTasks: episodes.filter((e) => e.source === "task_state").length,
      withRequestText: episodes.filter((e) => e.request !== null).length, verifiedPass: episodes.filter((e) => e.verifiedPass).length,
      guardTripped: episodes.filter((e) => e.guardTripped).length, infra: episodes.filter((e) => e.infra).length,
    },
    groups, rows: counts, dropped, redaction: red.counts, files: fileInfo, warnings,
  };
  return { report, files };
}

/** Writes <outDir>/<files> and manifest.json. Refuses a directory inside a git repository (the rows contain prompts). */
export function writeExport(outDir: string, result: ExportResult, opts: { allowInsideRepo?: boolean } = {}): string {
  const dir = path.resolve(outDir);
  if (opts.allowInsideRepo !== true && insideGitRepo(dir)) throw new Error("rlvr-export: refusing to write training data inside a git repository: " + dir);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, rs] of result.files) writeJsonl(path.join(dir, name), rs);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(result.report, null, 2) + "\n");
  return dir;
}

export function exportFromDataDir(dataDir: string, opts: ExportOptions = {}): ExportResult {
  return buildExport(loadProgressInputs(dataDir), opts);
}

/** Held-out evaluation requests from scripts/live/eval_set.json (+ eval_set_extra.json); missing files give an empty list. */
export function loadEvalRequests(files: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(f, "utf-8")) as { items?: Array<{ request?: string; split?: string }> };
      for (const i of doc.items ?? []) if (i.split === "heldout" && typeof i.request === "string") out.push(i.request);
    } catch { /* absent */ }
  }
  return out;
}

export function renderExportReport(r: ExportReport): string {
  const L: string[] = ["RLVR dataset export " + r.datasetId + " (" + r.schema + ", origin: " + r.origin + ")", ""];
  L.push("sources: " + r.source.outcomes + " outcomes, " + r.source.tasks + " tasks, " + r.source.trajectories + " trajectories");
  L.push("ledger: verified pass " + r.ledger.verifiedPass + ", unverified pass " + r.ledger.unverifiedPass + ", model failures " + r.ledger.fail + ", infrastructure failures " + r.ledger.infraFail);
  L.push("episodes: " + r.episodes.total + " (trajectory " + r.episodes.fromTrajectories + ", task " + r.episodes.fromTasks + "), with text " + r.episodes.withRequestText + ", verified pass " + r.episodes.verifiedPass + ", guard tripped " + r.episodes.guardTripped);
  L.push("groups (leak-free units): train " + r.groups.train + ", dev " + r.groups.dev + ", heldout " + r.groups.heldout, "", "rows:");
  for (const k of KINDS) L.push("  " + k.padEnd(12) + " train " + r.rows[k].train + "  dev " + r.rows[k].dev + "  heldout " + r.rows[k].heldout);
  if (Object.keys(r.dropped).length > 0) L.push("", "dropped: " + Object.entries(r.dropped).map(([k, v]) => k + " " + v).join(", "));
  if (Object.keys(r.redaction).length > 0) L.push("redactions: " + Object.entries(r.redaction).map(([k, v]) => k + " " + v).join(", "));
  for (const w of r.warnings) L.push("WARNING: " + w);
  return L.join("\n") + "\n";
}
