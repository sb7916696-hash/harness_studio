/**
 * The short report at the end of a routed turn that changed files: a plain assistant text part, deterministic (no model call), with
 * secret shapes redacted. It says who did the work, what changed, whether the harness's own check passed, and what it took to get there.
 */
import { redactText } from "../browser/selection-payload.js";
import type { VerifyResult } from "./verify.js";

export interface ChangedFile {
  /** Workspace-relative, forward slashes. */
  path: string;
  change: "created" | "modified" | "deleted";
}

export interface TaskReportInput {
  title: string | null;
  app: string | null;
  model: string | null;
  effort: string | null;
  level: string | null;
  /** How the app was used (native or bridge), when the decision log says. */
  mode?: string | null;
  files: ChangedFile[];
  verification: VerifyResult;
  repairRounds: number;
  maxRepairRounds: number;
  /** Attempts that failed before the answering model took over, in order. */
  handoffs: Array<{ from: string; reason: string }>;
}

const MAX_FILES = 15;
const MAX_REASON = 120;
const one = (s: string): string => s.replace(/\s+/g, " ").trim();
/** A provider's error body is shown by its message, not as the JSON it came in. */
const plainReason = (s: string): string => {
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(s)?.[1];
  const start = s.indexOf("{");
  return one(message === undefined || start < 0 ? s : s.slice(0, start) + message.replace(/\\(.)/g, "$1"));
};

function fileLine(files: ChangedFile[]): string {
  if (files.length === 0) return "none recorded";
  const shown = files.slice(0, MAX_FILES).map((f) => f.change + " " + f.path);
  return files.length + ": " + shown.join("; ") + (files.length > MAX_FILES ? "; and " + (files.length - MAX_FILES) + " more" : "");
}

function verificationLines(v: VerifyResult): string[] {
  const secs = (v.durationMs / 1000).toFixed(1) + "s";
  if (v.status === "pass") return ["- Verification: PASS: `" + v.command + "` exit 0 (" + secs + "), from " + v.source];
  if (v.status === "fail") {
    const how = v.timedOut ? "timed out (" + (v.reason ?? "") + ")" : "exit " + String(v.exitCode ?? "?");
    const out = [`- Verification: FAIL: \`${v.command}\` ${how} (${secs}), from ${v.source}`];
    if (v.tail.trim() !== "") out.push("", "```", v.tail.trim(), "```");
    return out;
  }
  const what = v.command === null ? "" : " (`" + v.command + "`)";
  return ["- Verification: UNVERIFIED" + what + ": " + (v.reason ?? "no verification ran") + ". A pass in the ledger counts as half until a check can run."];
}

export function buildTaskReport(i: TaskReportInput): string {
  const who = [i.app !== null && i.model !== null ? i.app + " / " + i.model : (i.app ?? i.model ?? "unknown"), i.effort !== null ? "effort " + i.effort : "no effort set", i.level !== null ? "level " + i.level : null, i.mode ?? null].filter((x): x is string => x !== null).join(" · ");
  const lines = [
    "**Task report**",
    "- Session: " + (i.title !== null && i.title !== "" ? i.title : "(untitled)"),
    "- Done by: " + who,
    "- Files changed (" + fileLine(i.files) + ")",
    ...verificationLines(i.verification),
    "- Repair rounds: " + i.repairRounds + " of " + i.maxRepairRounds,
    "- Handoffs: " + (i.handoffs.length === 0 ? "none" : i.handoffs.map((h) => h.from + " (" + plainReason(h.reason).slice(0, MAX_REASON) + ")").join(" → ") + (i.app !== null ? " → " + i.app + (i.model !== null ? "/" + i.model : "") : "")),
  ];
  return redactText(lines.join("\n"));
}
