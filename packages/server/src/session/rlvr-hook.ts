/**
 * RLVR wiring for the live path (docs/engineering/live/rlvr.md, hook point 1): one append-only trajectory per routed turn, written where
 * the verdict is known (verify-turn.ts finishRoutedTurn, `finally`, next to settleTurnOutcomes). Never throws: recording never breaks a turn.
 *
 * Stored under the data dir (rlvr/trajectories.jsonl), never in the repo (the recorder refuses a git checkout). The prompt is stored as a hash only.
 * The brain's confidence is recorded as null: OpenClawService.advise returns a fixed placeholder (0.8) and no model-stated confidence, and a
 * constant is not evidence.
 */
import type { Decision } from "../router/router.js";
import type { VerifyResult } from "../router/verify.js";
import { classifyIntent, hashPrompt } from "../outcomes/index.js";
import { compositeReward, newTrajectoryId, protectedViolations, type TrajectoryRecorder } from "../rlvr/index.js";

export interface RlvrContext {
  recorder: TrajectoryRecorder;
  /** From LiveTask: the persistent task and its current attempt. */
  ids: () => { taskId: string; attemptId: string } | null;
  startedAt: number;
  /** LiveTask.repairRoundsUsed(): same-agent intent/empty-reply repairs, added to the verify-loop repair rounds. */
  intentRepairs?: () => number;
}

export function recordLiveTrajectory(ctx: RlvrContext, d: { decisions: Decision[]; verification: VerifyResult | null; files: Array<{ path: string; change: "created" | "modified" | "deleted" }>; repairRounds: number }): void {
  try {
    const ids = ctx.ids();
    const repairRounds = d.repairRounds + Math.max(0, ctx.intentRepairs?.() ?? 0);
    const last = [...d.decisions].reverse().find((x) => x.picked !== null);
    if (ids === null || last === undefined || last.picked === null) return;
    const [app, ...rest] = last.picked.split("/");
    const v = d.verification;
    const ran = v !== null && !v.aborted && v.status !== "unverified";
    const status = v === null ? "not-applicable" : v.aborted ? "unverified" : v.status === "pass" ? "pass" : v.status === "fail" ? "fail" : "unverified";
    const violations = protectedViolations(d.files.map((f) => ({ path: f.path, status: f.change })));
    const hops = d.decisions.flatMap((x) => x.tried).filter((t) => t.result !== "answered");
    const verdict = status === "not-applicable" ? "unverified" : status;
    const rb = compositeReward({
      verdict, verifierSource: v === null ? "none" : "harness", verificationRan: ran, protectedViolations: violations, verifierErrored: v?.aborted === true,
      routing: { decidedApp: app!, decidedLevel: last.rating.level, finalApp: app!, verdict },
      durationMs: Date.now() - ctx.startedAt, repairRounds, fallbackHops: hops.length,
    });
    const answered = last.tried.find((t) => t.result === "answered");
    ctx.recorder.record({
      trajectoryId: newTrajectoryId(), taskId: ids.taskId, attemptId: ids.attemptId, promptHash: hashPrompt(last.prompt),
      decision: {
        app: app!, model: last.model ?? (rest.join("/") || null), effort: last.effort ?? null, level: last.rating.level, via: answered?.transport ?? "unknown", intent: classifyIntent(last.prompt),
        // brain confidence: null on purpose (see the file header); the field is simply left out.
        fallbacks: last.tried.flatMap((t, i) => (t.result === "answered" ? [] : [{ from: t.key, to: last.tried[i + 1]?.key ?? null, reason: (t.result + ": " + t.detail).slice(0, 300) }])),
      },
      verification: { status, source: v === null ? "none" : "harness", ran, command: v?.command ?? null, testsModified: violations.length > 0, protectedViolations: violations, errored: v?.aborted === true },
      reward: { components: rb.components, total: rb.total, unguardedTotal: rb.unguardedTotal, guard: rb.guard },
      usage: { durationMs: Date.now() - ctx.startedAt, repairRounds },
      startedAt: ctx.startedAt, endedAt: Date.now(),
    });
  } catch { /* recording never breaks a turn */ }
}
