/**
 * Holds a routed turn's "pass" rows until the harness has verified the turn.
 *
 * A pass written the moment the router accepts an answer only says the router was satisfied. The session manager runs a routed turn
 * inside runInTurnOutcomes(); the ledger wiring (index.ts) parks that turn's passes here instead of writing them, and
 * settleTurnOutcomes() writes them once with the harness's own verdict: verified pass, unverified pass (files changed, nothing could
 * check them), or a fail with errorClass `verify-failed`. A turn that changed no files is written as it always was.
 *
 * Repair rounds: the harness only repairs a change that FAILED verification, so a model whose answer came before a repair round
 * produced a change that failed. When another model repaired it, the first model is recorded as `verify-failed`; a model that
 * repaired its own work gets the final verdict (one row per model).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { OutcomeLedger } from "./ledger.js";
import type { OutcomeInput } from "./types.js";

/** A parked row: the outcome as the router saw it, and the repair round it was answered in. */
export type HeldRow = OutcomeInput & {
  /** 0 (or absent) for the model's first answer; +1 for each repair round the harness started before this answer. */
  round?: number;
};

export interface TurnOutcomes {
  /** Rows parked for this turn (passes only; a failed attempt is written at once). */
  held: HeldRow[];
  /** The repair round now running. */
  round: number;
}

const SEP = String.fromCharCode(0);
const store = new AsyncLocalStorage<TurnOutcomes>();

export function runInTurnOutcomes<T>(fn: (scope: TurnOutcomes) => Promise<T>): Promise<T> {
  const scope: TurnOutcomes = { held: [], round: 0 };
  return store.run(scope, () => fn(scope));
}

/** The scope the calling code runs in, when it is inside a routed turn. */
export function currentTurnOutcomes(): TurnOutcomes | undefined {
  return store.getStore();
}

export type TurnVerdict =
  /** No file changed: the parked rows are written unchanged. */
  | { kind: "none" }
  | { kind: "pass" }
  | { kind: "unverified" }
  | { kind: "fail" };

/**
 * Writes the parked rows with the verdict. `fallback` is one row to write when the turn parked none (the router reported no
 * accepted answer for it) but a verdict exists, so a verified result is never lost. Never throws.
 */
export function settleTurnOutcomes(scope: TurnOutcomes, ledger: Pick<OutcomeLedger, "record">, verdict: TurnVerdict, fallback?: OutcomeInput): void {
  const parked = scope.held.splice(0);
  if (verdict.kind === "none") {
    for (const { round: _round, ...row } of parked) record(ledger, row);
    return;
  }
  const lastRound = parked.reduce((n, h) => Math.max(n, h.round ?? 0), 0);
  // One row per model: the answer from the latest round it gave one in.
  const byModel = new Map<string, HeldRow>();
  for (const h of parked) byModel.set(h.app + SEP + h.model, h);
  const rows = [...byModel.values()];
  if (rows.length === 0 && fallback !== undefined) rows.push(fallback);
  for (const { round = 0, ...row } of rows) {
    if (round < lastRound) record(ledger, { ...row, result: "fail", errorClass: "verify-failed", verified: true });
    else if (verdict.kind === "pass") record(ledger, { ...row, result: "pass", verified: true });
    else if (verdict.kind === "unverified") record(ledger, { ...row, result: "pass", verified: false });
    else record(ledger, { ...row, result: "fail", errorClass: "verify-failed", verified: true });
  }
}

function record(ledger: Pick<OutcomeLedger, "record">, row: OutcomeInput): void {
  try {
    ledger.record(row);
  } catch { /* the ledger never breaks a turn */ }
}
