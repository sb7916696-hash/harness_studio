/**
 * Outcome ledger wiring: records each routed attempt, and gives the router a reliability tie-breaker.
 * The router's deterministic scoring stays the authority; see tiebreak.ts.
 */
import type { Router } from "../router/router.js";
import { classifyIntent, hashPrompt } from "./intent.js";
import { OutcomeLedger } from "./ledger.js";
import { currentTurnOutcomes } from "./turn-scope.js";
import type { ErrorClass, OutcomeInput } from "./types.js";

export { OutcomeLedger, type TriageRow } from "./ledger.js";
export { computeReliability, modelReliability, HALF_LIFE_DAYS, SMOOTHING_K } from "./reliability.js";
export { tieBreakByReliability } from "./tiebreak.js";
export { classifyIntent, hashPrompt } from "./intent.js";
export { runInTurnOutcomes, currentTurnOutcomes, settleTurnOutcomes, type HeldRow, type TurnOutcomes, type TurnVerdict } from "./turn-scope.js";
export * from "./types.js";

/** Maps the router's attempt result and detail text to an error class. */
export function classifyError(kind: "answered" | "limit" | "busy" | "failed", detail: string): ErrorClass {
  if (kind === "answered") return "none";
  if (/not signed in|AUTH|unauthori[sz]ed/i.test(detail)) return "auth";
  if (kind === "limit" || /QUOTA|RATE_LIMITED|BILLING/.test(detail)) return "quota";
  if (/no answer within|silent for|timed out|ETIMEDOUT/i.test(detail)) return "timeout";
  if (kind === "busy") return /ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|connection/i.test(detail) ? "network" : "busy";
  if (/no way in/i.test(detail)) return "no-way-in";
  if (/raw tool call|no answer/i.test(detail)) return "bad-output";
  if (/denied/i.test(detail)) return "denied";
  if (/^exit \d+/.test(detail)) return "exit";
  return "other";
}

/** One ledger per data dir, so the routes and the router share it. */
const ledgers = new Map<string, OutcomeLedger>();
export function ledgerFor(dataDir: string): OutcomeLedger {
  let l = ledgers.get(dataDir);
  if (l === undefined) {
    l = OutcomeLedger.inDataDir(dataDir);
    ledgers.set(dataDir, l);
  }
  return l;
}

/**
 * Writes one outcome. Inside a routed turn (session/manager.ts runs each in runInTurnOutcomes) a pass is parked instead: the harness
 * may still verify what the turn changed, and settleTurnOutcomes() writes it once with that verdict. A failed attempt is final and is
 * written at once.
 */
function write(ledger: OutcomeLedger, row: OutcomeInput): void {
  try {
    const scope = currentTurnOutcomes();
    if (scope !== undefined && row.result === "pass") scope.held.push({ ...row, round: scope.round });
    else ledger.record(row);
  } catch { /* the ledger never breaks routing */ }
}

/** Hooks the ledger into the router: outcomes recorded after each attempt, reliability breaking ties. */
export function attachOutcomeLedger(router: Router, ledger: OutcomeLedger): void {
  router.setReliability((app, model, level) => ledger.scoreFor(app, model, level));
  router.setOutcomeSink((o) => {
    write(ledger, {
      app: o.app, model: o.model, via: o.via, level: o.level, intent: classifyIntent(o.prompt), promptHash: hashPrompt(o.prompt),
      result: o.kind === "answered" ? "pass" : "fail", errorClass: classifyError(o.kind, o.detail), durationMs: Math.round(o.durationMs),
    });
  });
  attachSessionPath(router, ledger);
}

/**
 * The session path ("Universal Router · Auto", models.ts) reports each pick and failure through noteAnswer / noteFailure,
 * not through the outcome sink that Router.route uses, so without this its attempts never reached the ledger (found by
 * tests/flow-full.test.ts). One record per model pick: the first answered step of a prompt, and every failed attempt.
 * A whole-task agent ("agent") is recorded by Router.route itself, so it is skipped here to avoid a double count.
 */
function attachSessionPath(router: Router, ledger: OutcomeLedger): void {
  const marked = router as Router & { __outcomesAttached?: boolean };
  if (marked.__outcomesAttached === true) return;
  marked.__outcomesAttached = true;
  const answer = router.noteAnswer.bind(router);
  const failure = router.noteFailure.bind(router);
  const put = (key: string, via: string, prompt: string, level: "easy" | "medium" | "hard", result: "pass" | "fail", kind: "answered" | "limit" | "busy" | "failed", detail: string, ms: number): void => {
    const [app, ...rest] = key.split("/");
    write(ledger, {
      app: app!, model: rest.join("/") || "default", via, level, intent: classifyIntent(prompt), promptHash: hashPrompt(prompt),
      result, errorClass: classifyError(kind, detail), durationMs: Math.round(ms),
    });
  };
  const current = () => router.decisions.at(-1);
  router.noteAnswer = (key, kind, ms, first) => {
    answer(key, kind, ms, first);
    if (first && kind !== "agent") put(key, kind, current()?.prompt ?? "", current()?.rating.level ?? "medium", "pass", "answered", "", ms);
  };
  router.noteFailure = (key, kind, fault, detail, ms) => {
    failure(key, kind, fault, detail, ms);
    if (kind === "agent") return;
    const limit = fault === "QUOTA_EXHAUSTED" || fault === "RATE_LIMITED" || fault === "BILLING_REQUIRED";
    const k = limit ? "limit" : fault === "BUSY" ? "busy" : "failed";
    put(key, kind, current()?.prompt ?? "", current()?.rating.level ?? "medium", "fail", k, fault === "failed" ? detail : fault + ": " + detail, ms);
  };
}
