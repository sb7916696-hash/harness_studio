/**
 * What happens after a routed turn that changed files (docs/engineering/VERIFICATION.md): the harness verifies the change with the
 * project's own check, gives the model up to two repair rounds in the same session, writes the result to the outcome ledger, and
 * ends with a task report. Everything here is deterministic; the only model calls are the repair rounds the failure asks for.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Decision } from "../router/router.js";
import { diffAgainstBefore } from "../router/snapshot.js";
import { recordLiveTrajectory, type RlvrContext } from "./rlvr-hook.js";
import { buildTaskReport, type ChangedFile } from "../router/task-report.js";
import { classifyIntent, hashPrompt, type TurnOutcomes, type TurnVerdict, settleTurnOutcomes } from "../outcomes/index.js";
import type { OutcomeInput } from "../outcomes/types.js";
import { MAX_REPAIR_ROUNDS, detectVerifyCommand, readVerifySettings, runVerification, verifyAndRepair, type ExecFn, type VerifyResult } from "../router/verify.js";

export interface CheckpointRow {
  ckpt_id: string;
  manifest_json: string;
}

interface Manifest {
  files?: Array<{ path: string; sha256?: string; absent?: boolean; skipped?: string }>;
}

/** ckpt id -> manifest text, to tell later which checkpoints a run added to or grew. */
export function checkpointMarks(rows: CheckpointRow[]): Map<string, string> {
  return new Map(rows.map((r) => [r.ckpt_id, r.manifest_json]));
}

const sha = (file: string): string | null => {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return null; }
};

/**
 * The files the run changed, from the checkpoints the harness takes before each of its own writes: a file in a manifest that is new
 * or grew since `before`, compared with how it is now (a file written back with the same bytes is not a change).
 */
export function changedFilesSince(before: Map<string, string>, rows: CheckpointRow[], workspaceRoot: string): ChangedFile[] {
  return walkChanges(before, rows, workspaceRoot).map((c) => ({ path: c.path, change: c.change }));
}

/**
 * Unified-style diffs of what the turn changed, for the continuity payload: the bytes each file had before its first write are the
 * checkpoint's blob (`blobDir/<ckpt>/blobs/<sha[:2]>/<sha>`, harness TurnCheckpointer.dir), compared with the file now.
 */
export function checkpointDiffs(before: Map<string, string>, rows: CheckpointRow[], workspaceRoot: string, blobDir: string): Array<{ path: string; diff: string }> {
  return walkChanges(before, rows, workspaceRoot).map((c) => diffAgainstBefore(c.path, c.abs, c.absent ? { absent: true } : { sha: c.sha!, read: () => { try { return fs.readFileSync(path.join(blobDir, c.ckptId, "blobs", c.sha!.slice(0, 2), c.sha!)); } catch { return null; } } }));
}

function walkChanges(before: Map<string, string>, rows: CheckpointRow[], workspaceRoot: string): Array<{ path: string; abs: string; change: ChangedFile["change"]; ckptId: string; absent: boolean; sha?: string }> {
  const seen = new Set<string>();
  const out: Array<{ path: string; abs: string; change: ChangedFile["change"]; ckptId: string; absent: boolean; sha?: string }> = [];
  const root = path.resolve(workspaceRoot);
  for (const row of rows) {
    if (before.get(row.ckpt_id) === row.manifest_json) continue;
    let now: Manifest;
    let was: Manifest = {};
    try { now = JSON.parse(row.manifest_json) as Manifest; } catch { continue; }
    try { if (before.has(row.ckpt_id)) was = JSON.parse(before.get(row.ckpt_id)!) as Manifest; } catch { /* a new manifest */ }
    const known = new Set((was.files ?? []).map((f) => f.path));
    for (const f of now.files ?? []) {
      if (known.has(f.path) || seen.has(f.path) || f.skipped !== undefined) continue;
      seen.add(f.path);
      const current = sha(f.path);
      let change: ChangedFile["change"] | null = null;
      if (f.absent === true) change = current === null ? null : "created";
      else if (current === null) change = "deleted";
      else if (current !== f.sha256) change = "modified";
      if (change === null) continue;
      const rel = path.relative(root, path.resolve(f.path)).split(path.sep).join("/");
      out.push({ path: rel.startsWith("..") ? f.path : rel, abs: f.path, change, ckptId: row.ckpt_id, absent: f.absent === true, ...(f.sha256 !== undefined ? { sha: f.sha256 } : {}) });
    }
  }
  return out;
}

export interface RoutedTurnFinish {
  workspaceRoot: string;
  userHome: string;
  projectTrusted: boolean;
  /** Checkpoint rows as they were before the turn, and now. */
  before: Map<string, string>;
  rows: () => CheckpointRow[];
  /** The harness's own Bash behind the session's permission engine (verify.ts harnessExec). */
  exec: ExecFn;
  /** Gives the model the failure in this same session; true when its turn completed. */
  repair: (prompt: string) => Promise<boolean>;
  signal: () => AbortSignal | undefined;
  /** Decisions that did not exist before the turn started. */
  decisions: () => Decision[];
  title: () => string | null;
  scope: TurnOutcomes;
  ledger: Parameters<typeof settleTurnOutcomes>[1];
  /** Starts and ends the visible "working" state around verification, and shows the report. */
  publish: { begin: () => void; report: (text: string) => void };
  log?: (level: "warn", message: string) => void;
  /** RLVR trajectory recording (session/rlvr-hook.ts). Absent: nothing is recorded. */
  rlvr?: RlvrContext;
}

/** The turn's changes: Harness-Studio's own writes (checkpoints) plus what agents changed with their own tools (snapshot comparison). */
export function turnChanges(own: ChangedFile[], decisions: Decision[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const d of decisions) for (const f of d.actedFiles ?? []) byPath.set(f.path, { path: f.path, change: f.change });
  for (const f of own) byPath.set(f.path, f);
  return [...byPath.values()];
}

/** Runs the whole sequence for one routed turn. Never throws: the user's turn already succeeded. */
export async function finishRoutedTurn(d: RoutedTurnFinish): Promise<{ report: string | null; verification: VerifyResult | null }> {
  const decisions = d.decisions();
  const files = turnChanges(changedFilesSince(d.before, d.rows(), d.workspaceRoot), decisions);
  const picked = [...decisions].reverse().find((x) => x.picked !== null);
  const fallback = (): OutcomeInput | undefined => {
    if (picked === undefined || picked.picked === null) return undefined;
    const [app, ...rest] = picked.picked.split("/");
    return {
      app: app!, model: rest.join("/") || "default", via: picked.tried.find((t) => t.key === picked.picked)?.transport ?? "unknown", level: picked.rating.level,
      intent: classifyIntent(picked.prompt), promptHash: hashPrompt(picked.prompt), result: "pass", durationMs: 0,
    };
  };
  if (files.length === 0) {
    settleTurnOutcomes(d.scope, d.ledger, { kind: "none" });
    if (d.rlvr !== undefined) recordLiveTrajectory(d.rlvr, { decisions: d.decisions(), verification: null, files: [], repairRounds: 0 });
    return { report: null, verification: null };
  }
  let verdict: TurnVerdict = { kind: "none" };
  let verification: VerifyResult | null = null;
  let repairRounds = 0;
  let report: string | null = null;
  try {
    d.publish.begin();
    const settings = readVerifySettings(d.workspaceRoot, d.userHome, { projectTrusted: d.projectTrusted });
    const loop = await verifyAndRepair({
      detect: () => detectVerifyCommand(d.workspaceRoot, { override: settings.command }),
      run: (command) => runVerification({ command, cwd: d.workspaceRoot, exec: d.exec, timeoutMs: settings.timeoutMs, ...(d.signal() !== undefined ? { signal: d.signal()! } : {}) }),
      repair: d.repair,
      redetect: true,
      ...(d.signal() !== undefined ? { signal: d.signal()! } : {}),
    });
    verification = loop.final;
    repairRounds = loop.repairRounds;
    // A stopped verification says nothing about the work: the rows are written as the router saw them.
    verdict = loop.final.aborted ? { kind: "none" } : loop.final.status === "pass" ? { kind: "pass" } : loop.final.status === "fail" ? { kind: "fail" } : { kind: "unverified" };
    const now = d.decisions();
    const after = turnChanges(changedFilesSince(d.before, d.rows(), d.workspaceRoot), now);
    const last = [...now].reverse().find((x) => x.picked !== null) ?? picked;
    const [app, ...rest] = (last?.picked ?? "").split("/");
    const model = rest.join("/");
    const failed = now.flatMap((x) => x.tried.filter((t) => t.result !== "answered").map((t) => ({ from: t.key, reason: t.result + ": " + t.detail })));
    report = buildTaskReport({
      title: d.title() ?? last?.title ?? null,
      app: last?.picked != null ? app! : null,
      model: last?.picked != null ? (last.model ?? (model || null)) : null,
      effort: last?.effort ?? null,
      level: last?.rating.level ?? null,
      mode: last?.mode ?? null,
      files: after.length > 0 ? after : files,
      verification: loop.final,
      repairRounds,
      maxRepairRounds: MAX_REPAIR_ROUNDS,
      handoffs: failed,
    });
    if (settings.notes.length > 0) report += "\n- Settings: " + settings.notes.join(" ");
  } catch (e) {
    d.log?.("warn", "verification failed to run: " + (e as Error).message);
    verdict = { kind: "unverified" };
  } finally {
    settleTurnOutcomes(d.scope, d.ledger, verdict, fallback());
    if (d.rlvr !== undefined) recordLiveTrajectory(d.rlvr, { decisions: d.decisions(), verification, files, repairRounds });
  }
  if (report !== null) d.publish.report(report);
  return { report, verification };
}
