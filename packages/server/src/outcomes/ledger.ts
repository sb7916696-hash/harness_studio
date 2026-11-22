/**
 * The outcome ledger: one append-only JSONL line per routed task, kept under the data dir
 * (`<dataDir>/outcomes/outcomes.jsonl`, like the pool's and router's files: plain JSON, best-effort
 * writes that never break routing). Torn or corrupt lines are skipped on load.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeReliability, type ReliabilityIndex } from "./reliability.js";
import { OutcomeInputSchema, type ErrorClass, type Intent, type Level, type Outcome, type OutcomeInput, type ReliabilityRow } from "./types.js";

const MAX_KEPT = 20_000;

export interface TriageRow {
  id: string;
  at: number;
  /** Features a triage model can see before a task runs. */
  app: string;
  model: string;
  via: string;
  intent: Intent;
  level: Level;
  promptHash?: string;
  /** Labels. */
  label: "pass" | "fail";
  outcome: 1 | -1;
  errorClass: ErrorClass;
  durationMs: number;
  verified?: boolean;
}

export class OutcomeLedger {
  private outcomes: Outcome[] = [];
  private index: ReliabilityIndex | null = null;
  private indexAt = 0;
  /** The file ended in a torn line (a write cut short): the next record starts on a new line instead of being glued to it. */
  private tornTail = false;

  constructor(private readonly file: string | null, private readonly now: () => number = Date.now) {
    this.load();
  }

  static inDataDir(dataDir: string, now?: () => number): OutcomeLedger {
    return new OutcomeLedger(path.join(dataDir, "outcomes", "outcomes.jsonl"), now);
  }

  private load(): void {
    if (this.file === null) return;
    let text = "";
    try { text = fs.readFileSync(this.file, "utf-8"); } catch { return; }
    this.tornTail = text.length > 0 && !text.endsWith("\n");
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const o = JSON.parse(line) as Outcome;
        if (typeof o.app === "string" && typeof o.model === "string" && (o.result === "pass" || o.result === "fail") && typeof o.at === "number") this.outcomes.push(o);
      } catch { /* skip a torn line */ }
    }
    if (this.outcomes.length > MAX_KEPT) {
      this.outcomes = this.outcomes.slice(-MAX_KEPT);
      this.rewrite();
    }
  }

  private rewrite(): void {
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
      fs.writeFileSync(tmp, this.outcomes.map((o) => JSON.stringify(o)).join("\n") + (this.outcomes.length > 0 ? "\n" : ""));
      fs.renameSync(tmp, this.file);
    } catch { /* the ledger is advisory */ }
  }

  /** Validates and appends one outcome. Throws a ZodError on bad input. */
  record(input: OutcomeInput): Outcome {
    const v = OutcomeInputSchema.parse(input);
    const errorClass: ErrorClass = v.result === "pass" ? "none" : v.errorClass === undefined || v.errorClass === "none" ? "other" : v.errorClass;
    const o: Outcome = {
      id: crypto.randomUUID(), at: v.at ?? this.now(), app: v.app, model: v.model, via: v.via, intent: v.intent, level: v.level,
      result: v.result, outcome: v.result === "pass" ? 1 : -1, errorClass, durationMs: v.durationMs,
      ...(v.promptHash !== undefined ? { promptHash: v.promptHash } : {}),
      ...(v.verified !== undefined ? { verified: v.verified } : {}),
    };
    this.outcomes.push(o);
    this.index = null;
    if (this.file !== null) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.appendFileSync(this.file, (this.tornTail ? "\n" : "") + JSON.stringify(o) + "\n");
        this.tornTail = false;
      } catch { /* kept in memory */ }
    }
    if (this.outcomes.length > MAX_KEPT + 500) {
      this.outcomes = this.outcomes.slice(-MAX_KEPT);
      this.rewrite();
    }
    return o;
  }

  /** Newest first. */
  list(filter: { app?: string; model?: string; intent?: string; level?: string; result?: string; limit?: number } = {}): Outcome[] {
    const out = this.outcomes.filter((o) =>
      (filter.app === undefined || o.app === filter.app) && (filter.model === undefined || o.model === filter.model) &&
      (filter.intent === undefined || o.intent === filter.intent) && (filter.level === undefined || o.level === filter.level) &&
      (filter.result === undefined || o.result === filter.result));
    return out.slice(-(filter.limit ?? 200)).reverse();
  }

  count(): number {
    return this.outcomes.length;
  }

  private reliabilityIndex(): ReliabilityIndex {
    const t = this.now();
    // Decay moves with the clock: rebuilt after a new outcome or after a minute.
    if (this.index === null || t - this.indexAt > 60_000) {
      this.index = computeReliability(this.outcomes, t);
      this.indexAt = t;
    }
    return this.index;
  }

  reliability(filter: { app?: string; model?: string; intent?: string; level?: string } = {}): ReliabilityRow[] {
    return this.reliabilityIndex().rows.filter((r) =>
      (filter.app === undefined || r.app === filter.app) && (filter.model === undefined || r.model === filter.model) &&
      (filter.intent === undefined || r.intent === filter.intent) && (filter.level === undefined || r.level === filter.level));
  }

  /** 0..1, or undefined when this model has never been recorded. For the router's tie-break. */
  scoreFor(app: string, model: string, level: Level, intent?: Intent): number | undefined {
    return this.reliabilityIndex().score({ app, model, level, ...(intent !== undefined ? { intent } : {}) });
  }

  /** Labelled rows for a later triage-model training round. Carries no prompt text. */
  triageRows(): TriageRow[] {
    return this.outcomes.map((o) => ({
      id: o.id, at: o.at, app: o.app, model: o.model, via: o.via, intent: o.intent, level: o.level,
      ...(o.promptHash !== undefined ? { promptHash: o.promptHash } : {}),
      label: o.result, outcome: o.outcome, errorClass: o.errorClass, durationMs: o.durationMs,
      ...(o.verified !== undefined ? { verified: o.verified } : {}),
    }));
  }

  triageJsonl(): string {
    return this.triageRows().map((r) => JSON.stringify(r)).join("\n") + (this.outcomes.length > 0 ? "\n" : "");
  }

  /** Writes the triage rows to a file (atomic); returns the row count. */
  exportTriage(file: string): number {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    fs.writeFileSync(tmp, this.triageJsonl());
    fs.renameSync(tmp, file);
    return this.outcomes.length;
  }
}
