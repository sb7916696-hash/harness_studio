/**
 * The autopilot loop: one run at a time (lock), abortable, bounded, and it never throws out. Triggers: once shortly after start
 * (after the CLI auto-connection finished), every 15 minutes, Run now, and one throttled re-run when a prompt found no candidate.
 */
import { loadState } from "./state.js";
import { reconcile, type RunCache } from "./run.js";
import { RERUN_MIN_GAP_MS, RUN_INTERVAL_MS, STARTUP_DELAY_MS, type AutopilotDeps, type AutopilotState, type Report, type ReportFacts, type Trigger } from "./types.js";

export interface WaitingItem {
  kind: "sign-in" | "payment" | "desktop-consent" | "source-failing";
  text: string;
  appId?: string;
}

export interface AutopilotStatus {
  /** The loop's timer is on (false in tests and scripts that only run on demand). */
  scheduled: boolean;
  running: boolean;
  desktopConsent: boolean;
  intervalMs: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  report: Report | null;
  new: Report["new"] | null;
  waiting: WaitingItem[];
}

export function waitingFrom(facts: ReportFacts, consent: boolean): WaitingItem[] {
  const out: WaitingItem[] = [];
  for (const a of facts.signInNeeded) out.push({ kind: "sign-in", text: a.name + " needs you to sign in (open it once and log in); Harness-Studio cannot do that for you.", appId: a.id });
  for (const a of facts.paymentNeeded ?? []) out.push({ kind: "payment", text: a.name + " needs credits or a payment in its own app (" + a.note.slice(0, 100) + "); this is a state, not a failure, and Harness-Studio pays nothing.", appId: a.id });
  // Owner-approved spec change: desktop control is allowed by default and nothing asks for it. A user who turned it off is not nagged: no waiting item.
  void consent;
  for (const s of facts.failingSources) out.push({ kind: "source-failing", text: "Benchmark source " + s.id + " has failed " + s.failures + " times in a row" + (s.error !== "" ? " (" + s.error.slice(0, 120) + ")" : "") + "; its earlier data is kept." });
  return out;
}

export class Autopilot {
  private state: AutopilotState;
  private readonly cache: RunCache = {};
  private current: { promise: Promise<Report | null>; ctl: AbortController } | null = null;
  private timers: { first?: NodeJS.Timeout; every?: NodeJS.Timeout } = {};
  private nextAt: number | null = null;
  private lastStartAt = 0;
  private scheduledOn = false;

  constructor(private readonly deps: AutopilotDeps, private readonly opts: { intervalMs?: number; startDelayMs?: number; rerunGapMs?: number } = {}) {
    this.state = loadState(deps.stateFile);
    // The saved scan/inventory: a restart within their freshness window does not walk the machine again.
    if (this.state.cache?.scan !== undefined) this.cache.scan = this.state.cache.scan;
    if (this.state.cache?.inventory !== undefined) this.cache.inventory = this.state.cache.inventory;
  }

  get running(): boolean { return this.current !== null; }

  /** Starts a run unless one is going. Resolves with its report, or null when it was refused (running) or aborted. Never rejects. */
  run(trigger: Trigger, opts: { force?: boolean } = {}): { started: boolean; done: Promise<Report | null> } {
    if (this.current !== null) return { started: false, done: this.current.promise };
    const ctl = new AbortController();
    const slot = { promise: Promise.resolve<Report | null>(null), ctl };
    this.current = slot;
    const promise = (async (): Promise<Report | null> => {
      try {
        this.lastStartAt = this.deps.now();
        // Run Now ("manual") looks at the machine afresh; the scheduled run respects every step's freshness window,
        // so the system is scanned once and then only when its results are stale (3 h) or the user asks for a new scan.
        const { report, state } = await reconcile(this.deps, this.state, this.cache, { trigger, force: opts.force === true || trigger === "manual", signal: ctl.signal });
        this.state = state;
        if (!ctl.signal.aborted) {
          const failed = report.steps.filter((s) => s.status === "failed").map((s) => s.step);
          this.deps.log("info", "autopilot run (" + trigger + "): " + (failed.length === 0 ? "ok" : "failed steps: " + failed.join(", ")) + ", " + report.new.models.length + " new model(s)");
        }
        return ctl.signal.aborted ? null : report;
      } catch (e) {
        this.deps.log("error", "autopilot run crashed: " + (e as Error).message);
        return null;
      } finally {
        if (this.current === slot) this.current = null;
      }
    })();
    slot.promise = promise;
    return { started: true, done: promise };
  }

  abort(): boolean {
    if (this.current === null) return false;
    this.current.ctl.abort();
    return true;
  }

  /** One throttled re-run: a prompt found no usable candidate. Ignored while a run goes or one just started. */
  requestRerun(): boolean {
    if (!this.scheduledOn || this.current !== null || this.deps.now() - this.lastStartAt < (this.opts.rerunGapMs ?? RERUN_MIN_GAP_MS)) return false;
    return this.run("no-candidate").started;
  }

  /**
   * Starts the loop. The first run waits for `after` (the CLI auto-connection) and then for the start delay, so it never
   * blocks start-up and never runs before the connection step has finished.
   */
  schedule(after: Promise<unknown> = Promise.resolve()): void {
    if (this.scheduledOn) return;
    this.scheduledOn = true;
    const interval = this.opts.intervalMs ?? RUN_INTERVAL_MS;
    void after.catch(() => undefined).then(() => {
      if (!this.scheduledOn) return;
      this.nextAt = this.deps.now() + (this.opts.startDelayMs ?? STARTUP_DELAY_MS);
      this.timers.first = setTimeout(() => {
        void this.run("startup").done.then(() => this.arm(interval));
      }, this.opts.startDelayMs ?? STARTUP_DELAY_MS);
      this.timers.first.unref();
    });
  }

  private arm(interval: number): void {
    if (!this.scheduledOn) return;
    this.nextAt = this.deps.now() + interval;
    this.timers.every = setInterval(() => {
      this.nextAt = this.deps.now() + interval;
      void this.run("schedule");
    }, interval);
    this.timers.every.unref();
  }

  stop(): void {
    this.scheduledOn = false;
    if (this.timers.first !== undefined) clearTimeout(this.timers.first);
    if (this.timers.every !== undefined) clearInterval(this.timers.every);
    this.timers = {};
    this.nextAt = null;
    this.abort();
  }

  status(): AutopilotStatus {
    const report = this.state.lastReport;
    const consent = this.deps.desktopConsent();
    return {
      scheduled: this.scheduledOn, running: this.current !== null, desktopConsent: consent, intervalMs: this.opts.intervalMs ?? RUN_INTERVAL_MS,
      lastRunAt: this.state.lastRunAt, nextRunAt: this.scheduledOn ? this.nextAt : null, report, new: report?.new ?? null,
      waiting: report === null ? [] : waitingFrom(report.facts, consent),
    };
  }
}
