/**
 * Time-window policy ("use it or lose it"): pure functions, fake clock, no I/O.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_TASK_MINUTES, MINUTE, estimateMinutes, rankWithWindows, shouldCheckpoint, startWindow, windowStatus, type WindowCandidate, type WindowState } from "../src/router/window-scheduler.js";

const at = (h: number, m = 0, day = 6) => new Date(2026, 10, day, h, m, 0).getTime();
const win = (minutes: number | null, extra: Partial<WindowState> = {}): WindowState => ({ minutes, kind: "fixed-from-first-prompt", startedAt: null, confidence: "provider", ...extra });
const cand = (id: string, score: number, window?: WindowState): WindowCandidate => ({ id, score, ...(window !== undefined ? { window } : {}) });
const ids = (r: { ranked: Array<{ item: { id: string } }> }) => r.ranked.map((x) => x.item.id);

describe("window status", () => {
  it("a window that was never started is available in full, and starting it is counted", () => {
    const w = win(60);
    const s = windowStatus(w, at(9));
    expect(s).toMatchObject({ phase: "unstarted", remainingMs: 60 * MINUTE });
    const started = startWindow(w, at(9));
    expect(started).toMatchObject({ startedAt: at(9), starts: 1 });
    // Starting again while open changes nothing and counts nothing.
    expect(startWindow(started, at(9, 20))).toBe(started);
  });

  it("counts time from the real first prompt: 60 and 300 minute windows", () => {
    const one = win(60, { startedAt: at(9) });
    expect(windowStatus(one, at(9, 45))).toMatchObject({ phase: "open", elapsedMs: 45 * MINUTE, remainingMs: 15 * MINUTE });
    expect(windowStatus(one, at(10, 0))).toMatchObject({ phase: "exhausted", remainingMs: 0 });
    const five = win(300, { startedAt: at(9), kind: "resets-at-local-midnight" });
    expect(windowStatus(five, at(13, 59)).remainingMs).toBe(1 * MINUTE);
    expect(windowStatus(five, at(14, 0)).phase).toBe("exhausted");
  });

  it("resets at local midnight: used up at night, fresh the next morning", () => {
    const w = win(60, { kind: "resets-at-local-midnight", startedAt: at(22) });
    expect(windowStatus(w, at(23, 30)).phase).toBe("exhausted");
    expect(windowStatus(w, at(23, 30)).reopensAt).toBe(at(0, 0, 7));
    expect(windowStatus(w, at(8, 0, 7))).toMatchObject({ phase: "unstarted", remainingMs: 60 * MINUTE });
  });

  it("a window started late in the day ends at midnight, not after its full length", () => {
    const w = win(300, { kind: "resets-at-local-midnight", startedAt: at(22) });
    expect(windowStatus(w, at(22, 30)).remainingMs).toBe(90 * MINUTE);
    // Unstarted at 23:00 can offer only the hour left before the reset.
    expect(windowStatus(win(300, { kind: "resets-at-local-midnight" }), at(23)).remainingMs).toBe(60 * MINUTE);
  });

  it("resets at a given time of day", () => {
    const w = win(60, { kind: "resets-at-given-time", resetsAtMinuteOfDay: 5 * 60, startedAt: at(4, 30) });
    expect(windowStatus(w, at(4, 50)).remainingMs).toBe(10 * MINUTE); // cut by the 05:00 reset
    expect(windowStatus(w, at(5, 1)).phase).toBe("unstarted");
  });

  it("a rolling window renews after its rest time", () => {
    const w = win(60, { kind: "rolling", renewAfterMinutes: 120, startedAt: at(9) });
    expect(windowStatus(w, at(10, 30)).phase).toBe("exhausted");
    expect(windowStatus(w, at(12, 1)).phase).toBe("unstarted");
  });

  it("an unknown window is never unlimited: no remaining time is claimed", () => {
    for (const w of [win(null), win(0), win(60, { confidence: "unknown" })]) {
      const s = windowStatus(w, at(9));
      expect(s.phase).toBe("unknown");
      expect(s.remainingMs).toBeNull();
    }
  });
});

describe("checkpoint before the window ends", () => {
  it("is due inside the safety margin, not before, and never for unstarted or unknown windows", () => {
    const w = win(60, { startedAt: at(9) });
    expect(shouldCheckpoint(w, at(9, 50), 5 * MINUTE)).toBe(false);
    expect(shouldCheckpoint(w, at(9, 55), 5 * MINUTE)).toBe(true);
    expect(shouldCheckpoint(w, at(10, 5), 5 * MINUTE)).toBe(true); // already over: save now
    expect(shouldCheckpoint(win(60), at(9), 5 * MINUTE)).toBe(false);
    expect(shouldCheckpoint(win(null), at(9), 5 * MINUTE)).toBe(false);
  });

  it("an assumed window length gets a wider margin than one the provider gave", () => {
    const given = win(60, { startedAt: at(9), confidence: "provider" });
    const assumed = win(60, { startedAt: at(9), confidence: "assumed" });
    expect(shouldCheckpoint(given, at(9, 52), 5 * MINUTE)).toBe(false);
    expect(shouldCheckpoint(assumed, at(9, 52), 5 * MINUTE)).toBe(true);
  });
});

describe("ranking with windows", () => {
  const opts = { estimatedTaskMinutes: 10, safetyMarginMs: 2 * MINUTE };

  it("open windows go before better-scored unwindowed models", () => {
    const r = rankWithWindows([cand("big", 90), cand("free-hour", 10, win(60))], at(9), opts);
    expect(ids(r)).toEqual(["free-hour", "big"]);
    expect(r.ranked[0]).toMatchObject({ priority: "window", startsWindow: true });
    expect(r.ranked[0]!.reason).toMatch(/not started/);
  });

  it("two windowed apps: the one that expires soonest first; a running clock before an unstarted one", () => {
    const a = win(300, { startedAt: at(8), kind: "resets-at-local-midnight" }); // ends 13:00
    const b = win(60, { startedAt: at(9, 30) }); // ends 10:30
    const c = win(60); // not started
    const r = rankWithWindows([cand("a", 50, a), cand("c", 99, c), cand("b", 10, b), cand("plain", 70)], at(10), opts);
    expect(ids(r)).toEqual(["b", "a", "c", "plain"]);
  });

  it("sticky: the app used for the last task stays first while it can take the next", () => {
    const a = win(300, { startedAt: at(8), kind: "resets-at-local-midnight" });
    const b = win(60, { startedAt: at(9, 30) });
    const rows = [{ ...cand("a/x", 50, a), appId: "a" }, { ...cand("b/x", 10, b), appId: "b" }];
    expect(ids(rankWithWindows(rows, at(10), opts))).toEqual(["b/x", "a/x"]);
    const sticky = rankWithWindows(rows, at(10), { ...opts, stickyId: "a" });
    expect(ids(sticky)).toEqual(["a/x", "b/x"]);
    expect(sticky.ranked[0]!.priority).toBe("sticky");
    // Once the sticky one cannot finish the next task, another window takes over.
    const withC = [...rows, { ...cand("c/x", 5, win(60)), appId: "c" }];
    const late = rankWithWindows(withC, at(12, 40), { estimatedTaskMinutes: 30, safetyMarginMs: 2 * MINUTE, canCheckpoint: false, stickyId: "a" });
    expect(ids(late)).toEqual(["c/x", "a/x"]);
    expect(late.ranked[1]!.priority).toBe("demoted");
  });

  it("skips a window whose time left is below the task's estimate, unless progress can be saved", () => {
    const short = win(60, { startedAt: at(9) }); // 8 min left at 09:52
    const rows = [cand("short", 10, short), cand("plain", 50)];
    const strict = rankWithWindows(rows, at(9, 52), { ...opts, canCheckpoint: false });
    expect(ids(strict)).toEqual(["plain", "short"]);
    expect(strict.ranked[1]!.priority).toBe("demoted");
    const saving = rankWithWindows(rows, at(9, 52), { ...opts, canCheckpoint: true });
    expect(ids(saving)).toEqual(["short", "plain"]);
    expect(saving.ranked[0]!.reason).toMatch(/progress is saved/);
    // Inside the safety margin nothing new is started even when progress can be saved.
    expect(ids(rankWithWindows(rows, at(9, 59), { ...opts, canCheckpoint: true }))).toEqual(["plain", "short"]);
  });

  it("a used-up window is left out", () => {
    const r = rankWithWindows([cand("done", 90, win(60, { startedAt: at(8) })), cand("plain", 10)], at(10), opts);
    expect(ids(r)).toEqual(["plain"]);
    expect(r.skipped[0]!.reason).toMatch(/used up/);
  });

  it("an unknown window gets no priority and is not treated as unlimited", () => {
    const r = rankWithWindows([cand("mystery", 40, win(null)), cand("plain", 50), cand("hour", 5, win(60))], at(9), opts);
    expect(ids(r)).toEqual(["hour", "plain", "mystery"]);
    expect(r.ranked[2]!.reason).toMatch(/unknown/);
  });

  it("candidates without a window keep exactly their score order", () => {
    const r = rankWithWindows([cand("b", 20), cand("a", 30), cand("c", 10)], at(9), opts);
    expect(ids(r)).toEqual(["a", "b", "c"]);
    expect(r.ranked.every((x) => x.reason === "" && !x.startsWindow)).toBe(true);
  });
});

describe("estimated task minutes", () => {
  it("is an input: the caller's number wins, the per-level table is the default and can be replaced", () => {
    expect(estimateMinutes("hard")).toBe(DEFAULT_TASK_MINUTES.hard);
    expect(estimateMinutes("easy", 45)).toBe(45);
    expect(estimateMinutes("medium", null, { easy: 1, medium: 3, hard: 9 })).toBe(3);
    expect(estimateMinutes("medium", Number.NaN)).toBe(DEFAULT_TASK_MINUTES.medium);
  });
});
