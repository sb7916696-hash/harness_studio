/**
 * Search-engine health: spotting a bot-challenge page and remembering which engine sent one.
 *
 * A challenge is DETECTED and REPORTED, never bypassed: an engine that answered with a block
 * (HTTP 403/418/429, a captcha / "unusual traffic" page, a proof-of-work gate) is skipped for a
 * cooldown and the next engine in the chain is used. Nothing here tries to solve or evade it.
 */

export type EngineState = "ok" | "blocked" | "empty" | "unreachable";

export interface ChallengeInput {
  /** HTTP status of the answer, when known. */
  status?: number | null;
  /** The final address after redirects, when known. */
  url?: string | null;
  /** The page's visible text (or the start of the body). */
  text?: string | null;
  /** How many real results were found on the page. When above zero the text is not suspected (a footer may say "robot"). */
  resultCount?: number | null;
}

const BLOCK_STATUS = new Set([403, 418, 429, 503]);
const BLOCK_URL = /\/sorry\/index|\/static-pages\/home-error\/|error-pages\/blocked|\/captcha|\/challenge\b|\/anubis\//i;
const BLOCK_TEXT =
  /captcha|unusual traffic|verify you are human|verifying your request|not a robot|are you a robot|verification required|automated quer(?:y|ies)|temporarily suspended|access (?:is )?denied|anomaly in your|bot (?:detection|protection)|proof[- ]of[- ]work|altcha|anubis/i;

/** A short reason when the answer is a bot challenge or block, otherwise null. */
export function detectChallenge(input: ChallengeInput): string | null {
  if (input.status !== undefined && input.status !== null && BLOCK_STATUS.has(input.status)) return "HTTP " + input.status;
  if (input.url && BLOCK_URL.test(input.url)) return "challenge page (" + new URL(input.url, "http://x").pathname.slice(0, 60) + ")";
  if ((input.resultCount ?? 0) === 0 && input.text) {
    const found = BLOCK_TEXT.exec(input.text.slice(0, 6000));
    if (found !== null) return "challenge text (\"" + found[0].toLowerCase() + "\")";
  }
  return null;
}

export interface HealthEntry {
  state: EngineState;
  reason: string;
  /** Epoch ms until which the engine is skipped (0 when healthy). */
  until: number;
}

export interface EngineHealthOptions {
  /** Cooldown after a challenge/block. Default 30 minutes. */
  blockedMs?: number;
  /** Cooldown after a page with no results at all (a silent block). Default 10 minutes. */
  emptyMs?: number;
  /** Cooldown after a network failure. Default 2 minutes. */
  unreachableMs?: number;
  now?: () => number;
}

/** Per-engine memory: who answered, who blocked us, and until when to leave them alone. */
export class EngineHealth {
  private readonly entries = new Map<string, HealthEntry>();
  private readonly blockedMs: number;
  private readonly emptyMs: number;
  private readonly unreachableMs: number;
  private readonly now: () => number;

  constructor(options: EngineHealthOptions = {}) {
    this.blockedMs = options.blockedMs ?? 30 * 60_000;
    this.emptyMs = options.emptyMs ?? 10 * 60_000;
    this.unreachableMs = options.unreachableMs ?? 2 * 60_000;
    this.now = options.now ?? Date.now;
  }

  markOk(id: string): void {
    this.entries.set(id, { state: "ok", reason: "", until: 0 });
  }

  markBlocked(id: string, reason: string): void {
    this.entries.set(id, { state: "blocked", reason, until: this.now() + this.blockedMs });
  }

  markEmpty(id: string, reason: string): void {
    this.entries.set(id, { state: "empty", reason, until: this.now() + this.emptyMs });
  }

  markUnreachable(id: string, reason: string): void {
    this.entries.set(id, { state: "unreachable", reason, until: this.now() + this.unreachableMs });
  }

  /** The cooldown an engine is under, or null when it may be used. */
  cooldown(id: string): { until: number; reason: string; state: EngineState } | null {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.state === "ok") return null;
    if (this.now() >= entry.until) {
      this.entries.delete(id);
      return null;
    }
    return { until: entry.until, reason: entry.reason, state: entry.state };
  }

  clear(id?: string): void {
    if (id === undefined) this.entries.clear();
    else this.entries.delete(id);
  }

  snapshot(): Record<string, HealthEntry> {
    const out: Record<string, HealthEntry> = {};
    for (const id of [...this.entries.keys()]) {
      const cooling = this.cooldown(id);
      const entry = this.entries.get(id);
      if (entry !== undefined) out[id] = cooling !== null ? entry : { state: "ok", reason: "", until: 0 };
    }
    return out;
  }
}

/** Engines to try, in order: the preferred one first, then the configured order, minus disabled ones. */
export function orderEngines(all: readonly string[], preferred: string | undefined, disabled: readonly string[] = []): string[] {
  const usable = all.filter((id) => !disabled.includes(id));
  if (preferred !== undefined && usable.includes(preferred)) return [preferred, ...usable.filter((id) => id !== preferred)];
  return usable;
}
