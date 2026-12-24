/**
 * Time-limited quota windows: "use it or lose it". Pure policy, no I/O, no clock of its own
 * (every function takes `now`), so it is tested with a fake clock.
 *
 * Some apps give a limited amount of time (Freebuff: an hour-long session that starts on the
 * first prompt; others reset daily). Time not used inside a window is lost, so the router should:
 *
 *  1. put apps whose window is open (or has never been started: it starts on the first prompt)
 *     ahead of every unwindowed model;
 *  2. among them, use the one that is already running out first (a running clock wastes time now);
 *     a window not started yet comes after, the one that would be lost soonest first;
 *  3. stay on the same windowed app for consecutive tasks (sticky) while it can still do the next;
 *  4. not start a task that the window cannot finish, unless progress can be checkpointed;
 *  5. save progress (shouldCheckpoint) a safety margin BEFORE the window ends, so the next model
 *     continues from the handoff and no work is lost.
 *
 * A window whose length is not known is never treated as unlimited: it gets no priority and is not
 * promised anything. The window length is DATA (the user's setting or the app registry), never
 * hard-coded here.
 */

export type WindowKind = "fixed-from-first-prompt" | "rolling" | "resets-at-local-midnight" | "resets-at-given-time";
/** Where the window's length and reset came from. "unknown" is never trusted. */
export type WindowConfidence = "provider" | "assumed" | "unknown";

export interface WindowState {
  /** Length of the allowance in minutes; null or 0 = not known. */
  minutes: number | null;
  kind: WindowKind;
  /** The real first prompt of the current period, epoch ms; null = never started (starts on first prompt). */
  startedAt: number | null;
  confidence: WindowConfidence;
  /** resets-at-given-time: minutes after local midnight when the allowance renews (0 = midnight). */
  resetsAtMinuteOfDay?: number;
  /** rolling: minutes after the window ends before a new one may start (default: its length). */
  renewAfterMinutes?: number;
  /** The app itself said the allowance is used up (kept until the period ends). */
  usedUp?: boolean;
  /** How many times a window has been started (counted on every real start). */
  starts?: number;
}

export type WindowPhase = "unstarted" | "open" | "exhausted" | "unknown";

export interface WindowStatus {
  phase: WindowPhase;
  /** Time spent in the current window (0 when unstarted or unknown start). */
  elapsedMs: number;
  /** Time left; null when the window is unknown (never read as unlimited). */
  remainingMs: number | null;
  /** When the allowance ends (for an unstarted window: when it would end if started now). */
  expiresAt: number | null;
  /** When the period ends and the allowance renews (daily kinds, rolling, fixed after 24 h); null if not known. */
  reopensAt: number | null;
}

export const MINUTE = 60_000;
/** Default estimated task length per router level, in minutes. Configurable; a learned estimate replaces it later. */
export const DEFAULT_TASK_MINUTES: Record<"easy" | "medium" | "hard", number> = { easy: 2, medium: 8, hard: 20 };
/** Save progress this long before the window ends. Must exceed the longest single step. */
export const DEFAULT_SAFETY_MARGIN_MS = 3 * MINUTE;
/** A window whose length is only assumed gets this many times the margin. */
const ASSUMED_MARGIN_FACTOR = 2;

/** Estimated minutes for a task of this level: the caller's own number wins over the table. */
export function estimateMinutes(level: "easy" | "medium" | "hard", override?: number | null, table: Record<"easy" | "medium" | "hard", number> = DEFAULT_TASK_MINUTES): number {
  if (override !== undefined && override !== null && Number.isFinite(override) && override >= 0) return override;
  return table[level];
}

/** The next local time of day (minutes after midnight) strictly after `after`. */
function nextBoundary(after: number, minuteOfDay: number): number {
  const d = new Date(after);
  d.setHours(0, 0, 0, 0);
  d.setMinutes(minuteOfDay);
  if (d.getTime() <= after) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** The extra waiting time that `margin` should cover for this window (assumed lengths get a wider margin). */
export function marginFor(w: WindowState, baseMarginMs: number = DEFAULT_SAFETY_MARGIN_MS): number {
  return w.confidence === "assumed" ? baseMarginMs * ASSUMED_MARGIN_FACTOR : baseMarginMs;
}

/** Where a window stands at `now`. Renews itself when its period has ended. */
export function windowStatus(w: WindowState, now: number): WindowStatus {
  const lengthMs = w.minutes !== null && w.minutes > 0 ? w.minutes * MINUTE : null;
  if (lengthMs === null || w.confidence === "unknown") {
    return { phase: "unknown", elapsedMs: w.startedAt !== null ? Math.max(0, now - w.startedAt) : 0, remainingMs: null, expiresAt: null, reopensAt: null };
  }
  const daily = w.kind === "resets-at-local-midnight" || w.kind === "resets-at-given-time";
  const minuteOfDay = w.kind === "resets-at-given-time" ? (w.resetsAtMinuteOfDay ?? 0) : 0;
  // The period a started window belongs to, and when it ends.
  const periodEnd = (startedAt: number): number => {
    if (daily) return nextBoundary(startedAt, minuteOfDay);
    if (w.kind === "rolling") return startedAt + lengthMs + (w.renewAfterMinutes ?? w.minutes!) * MINUTE;
    return startedAt + 24 * 60 * MINUTE;
  };
  let startedAt = w.startedAt;
  if (startedAt !== null && now >= periodEnd(startedAt)) startedAt = null; // a new period: nothing used yet
  if (startedAt === null) {
    // Never started (or renewed): available. It would end `minutes` after a first prompt, but not past the reset.
    const reset = daily ? nextBoundary(now, minuteOfDay) : null;
    const remainingMs = reset !== null ? Math.min(lengthMs, reset - now) : lengthMs;
    return { phase: "unstarted", elapsedMs: 0, remainingMs, expiresAt: now + remainingMs, reopensAt: reset };
  }
  const reopensAt = periodEnd(startedAt);
  const expiresAt = Math.min(startedAt + lengthMs, reopensAt);
  const elapsedMs = Math.max(0, now - startedAt);
  if (w.usedUp === true || now >= expiresAt) return { phase: "exhausted", elapsedMs, remainingMs: 0, expiresAt, reopensAt };
  return { phase: "open", elapsedMs, remainingMs: expiresAt - now, expiresAt, reopensAt };
}

/** The window after a real first prompt: an unstarted (or renewed) window starts now and the start is counted. */
export function startWindow(w: WindowState, now: number): WindowState {
  const s = windowStatus(w, now);
  if (s.phase !== "unstarted") return w;
  const { usedUp: _usedUp, ...rest } = w;
  return { ...rest, startedAt: now, starts: (w.starts ?? 0) + 1 };
}

/**
 * True when progress should be saved NOW: the window ends within the safety margin (or has ended).
 * An unstarted or unknown window gives no reason to save. The router saves the task (the existing
 * handoff) and moves to the next model before the window closes.
 */
export function shouldCheckpoint(w: WindowState, now: number, safetyMarginMs: number = DEFAULT_SAFETY_MARGIN_MS): boolean {
  const s = windowStatus(w, now);
  if (s.phase === "exhausted") return w.startedAt !== null;
  if (s.phase !== "open" || s.remainingMs === null) return false;
  return s.remainingMs <= marginFor(w, safetyMarginMs);
}

export interface WindowCandidate {
  id: string;
  /** The app this model belongs to (sticky use is per app); defaults to `id`. */
  appId?: string;
  score: number;
  /** Absent for an app without a time window: its ranking is left exactly as it was. */
  window?: WindowState | undefined;
  /** False: its open window is no reason to go first for this task (it is ranked by score like the rest). Default true. */
  worthFirst?: boolean;
}

export interface RankOptions {
  /** How long the task is expected to take, in minutes (the caller's input). */
  estimatedTaskMinutes: number;
  safetyMarginMs?: number;
  /** Whether progress can be saved and continued elsewhere (the router's handoff): default true. */
  canCheckpoint?: boolean;
  /** The app used for the previous task: kept first while it is still eligible. */
  stickyId?: string | null;
}

export type WindowPriority = "sticky" | "window" | "normal" | "demoted";

export interface RankedWindowCandidate<T extends WindowCandidate> {
  item: T;
  priority: WindowPriority;
  /** One line for the app's "why", empty for an unwindowed candidate. */
  reason: string;
  /** Choosing this candidate starts a window that has not started yet (count it). */
  startsWindow: boolean;
}

export interface WindowRanking<T extends WindowCandidate> {
  ranked: Array<RankedWindowCandidate<T>>;
  /** Windowed candidates left out because their allowance is used up. */
  skipped: Array<{ item: T; reason: string }>;
}

const minutesText = (ms: number): string => (ms < MINUTE ? "under a minute" : Math.round(ms / MINUTE) + " min");

/**
 * Orders candidates for "use it or lose it". Candidates without a window keep their own order
 * (by score) and sit after the windowed ones that are worth using now; windows that cannot take
 * the task go last; used-up windows are left out.
 */
export function rankWithWindows<T extends WindowCandidate>(candidates: T[], now: number, opts: RankOptions): WindowRanking<T> {
  const base = opts.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS;
  const canCheckpoint = opts.canCheckpoint ?? true;
  const needMs = Math.max(0, opts.estimatedTaskMinutes) * MINUTE;
  type Row = RankedWindowCandidate<T> & { key: [number, number, number] };
  const eligible: Row[] = [];
  const normal: Array<RankedWindowCandidate<T>> = [];
  const demoted: Array<RankedWindowCandidate<T>> = [];
  const skipped: Array<{ item: T; reason: string }> = [];

  for (const item of candidates) {
    const w = item.window;
    if (w === undefined) {
      normal.push({ item, priority: "normal", reason: "", startsWindow: false });
      continue;
    }
    const s = windowStatus(w, now);
    if (s.phase === "unknown") {
      // Length unknown: not unlimited, no priority, no promise.
      normal.push({ item, priority: "normal", reason: "time window unknown: not counted as unlimited", startsWindow: false });
      continue;
    }
    if (s.phase === "exhausted") {
      skipped.push({ item, reason: "its time window is used up" + (s.reopensAt !== null ? ", renews " + new Date(s.reopensAt).toLocaleString() : "") });
      continue;
    }
    if (item.worthFirst === false) {
      normal.push({ item, priority: "normal", reason: "", startsWindow: s.phase === "unstarted" });
      continue;
    }
    const remaining = s.remainingMs!;
    const margin = marginFor(w, base);
    const usable = remaining - margin;
    const fits = remaining >= needMs + margin;
    const startsWindow = s.phase === "unstarted";
    const note = (extra: string) => "time window " + (startsWindow ? "not started (starts on first prompt), " : "open, ") + minutesText(remaining) + " left" + (w.confidence === "assumed" ? " (assumed)" : "") + extra;
    if (usable <= 0) {
      demoted.push({ item, priority: "demoted", reason: note(": too little left to start anything"), startsWindow });
      continue;
    }
    if (!fits && !canCheckpoint) {
      demoted.push({ item, priority: "demoted", reason: note(": shorter than the task (~" + Math.round(opts.estimatedTaskMinutes) + " min) and progress can't be saved"), startsWindow });
      continue;
    }
    const reason = note(fits ? ": used first" : ": shorter than the task, progress is saved before it ends");
    // Order: a running clock first (soonest end), then windows not started (soonest loss first).
    const group = startsWindow ? 1 : 0;
    const when = startsWindow ? (s.reopensAt ?? Number.MAX_SAFE_INTEGER) : s.expiresAt!;
    eligible.push({ item, priority: "window", reason, startsWindow, key: [group, when, -item.score] });
  }

  eligible.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
  // Sticky: every eligible model of the app used for the last task goes first (same app, same window).
  const isSticky = (r: Row) => opts.stickyId !== undefined && opts.stickyId !== null && (r.item.appId ?? r.item.id) === opts.stickyId;
  const ordered = [...eligible.filter(isSticky), ...eligible.filter((r) => !isSticky(r))];
  const front = ordered.map(({ key: _key, ...r }) => (isSticky({ ...r, key: _key }) ? { ...r, priority: "sticky" as const, reason: r.reason + "; same app as the last task" } : r));
  const byScore = (a: RankedWindowCandidate<T>, b: RankedWindowCandidate<T>) => b.item.score - a.item.score;
  return { ranked: [...front, ...normal.sort(byScore), ...demoted.sort(byScore)], skipped };
}
