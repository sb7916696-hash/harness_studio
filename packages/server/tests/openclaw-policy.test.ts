/**
 * Parity: the TypeScript routing policy (openclaw/policy.ts) must give the same decision, ranking and reason as the
 * stored label of vci_brain/scenario/oracle.py, when given the stored gold facts. First 300 route rows of test.jsonl.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { errorPolicy, routePolicy, type Facts, type WireCandidate, type WireLimits } from "../src/openclaw/policy.js";

const DATA = path.resolve(import.meta.dirname, "../../../vci_brain/artifacts/data/vci/test.jsonl");

interface Row {
  task: string;
  id: string;
  input: { request: string; candidates: WireCandidate[]; state: { limits?: WireLimits; previous?: string | null; duplicate?: boolean } };
  output: { intent: string; level: string; time: string; needs: string[]; decision: string; ranking: Array<{ app: string; via: string }>; reason: string };
  meta: { facts: Facts };
}

function routeRows(limit: number): Row[] {
  const rows: Row[] = [];
  for (const line of fs.readFileSync(DATA, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as Row;
    if (row.task !== "route") continue;
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

// test.jsonl is derived data (git-ignored): `python -m vci_brain.scenario.build_dataset` regenerates it from the seed.
// Without it there is nothing to compare against, so the parity suite is skipped with this reason instead of failing at load.
const HAVE_DATA = fs.existsSync(DATA);
if (!HAVE_DATA) console.warn("openclaw-policy parity skipped: " + DATA + " is missing (run python -m vci_brain.scenario.build_dataset)");

describe.skipIf(!HAVE_DATA)("routing policy parity with vci_brain/scenario/oracle.py", () => {
  const rows = HAVE_DATA ? routeRows(300) : [];

  it("has the 300 rows and covers every decision kind", () => {
    expect(rows.length).toBe(300);
    const kinds = new Set(rows.map((r) => r.output.decision));
    for (const k of ["execute", "split", "defer", "reroute", "refuse", "needs_information"]) expect(kinds.has(k)).toBe(true);
  });

  it("gives the stored decision, ranking and reason for each row (gold facts in)", () => {
    const mismatches: string[] = [];
    for (const r of rows) {
      const got = routePolicy(r.meta.facts, r.input.candidates, r.input.state.limits ?? {}, r.input.state.previous ?? null, r.input.state.duplicate === true);
      const want = r.output;
      const same =
        got.decision === want.decision && got.reason === want.reason && got.intent === want.intent && got.level === want.level &&
        got.time === want.time && JSON.stringify(got.needs) === JSON.stringify(want.needs) && JSON.stringify(got.ranking) === JSON.stringify(want.ranking);
      if (!same) mismatches.push(r.id + ": want " + JSON.stringify(want) + " got " + JSON.stringify(got));
    }
    expect(mismatches.slice(0, 3)).toEqual([]);
  });

  it("applies the error policy like error_oracle", () => {
    expect(errorPolicy("rate_limited", true)).toEqual({ kind: "error", class: "rate_limited", action: "wait", wait: "known" });
    expect(errorPolicy("quota_exhausted", false)).toEqual({ kind: "error", class: "quota_exhausted", action: "reroute", wait: "assumed" });
    expect(errorPolicy("auth", true)).toEqual({ kind: "error", class: "auth", action: "sign_in", wait: "none" });
    expect(errorPolicy("context_limit", false).action).toBe("shrink_request");
  });

  it("covers the rules by hand: window first, window too short, named application, hard without a strong model", () => {
    const strong: WireCandidate = { app: "a", state: "connected", via: "cli_headless", tier: "strong" };
    const fast: WireCandidate = { app: "b", state: "connected", via: "cli_acp", tier: "fast", win: 30 };
    const facts: Facts = { intent: "bug_fix", level: "easy", duration: "short" };
    expect(routePolicy(facts, [strong, fast], {}, null, false)).toMatchObject({ decision: "execute", reason: "limited_window_first", ranking: [{ app: "b" }, { app: "a" }] });
    expect(routePolicy({ ...facts, duration: "long" }, [{ ...fast, win: 10 }], {}, null, false)).toMatchObject({ decision: "split", reason: "window_too_short" });
    expect(routePolicy({ ...facts, named_app: "a" }, [strong, fast], {}, null, false)).toMatchObject({ reason: "requested_application", ranking: [{ app: "a" }, { app: "b" }] });
    expect(routePolicy({ ...facts, level: "hard" }, [{ ...fast, win: undefined }], {}, null, false)).toMatchObject({ decision: "split", reason: "large_task_no_strong_model" });
    expect(routePolicy(facts, [strong], {}, "gone", false)).toMatchObject({ decision: "reroute", reason: "previous_unavailable" });
    expect(routePolicy({ intent: "unsafe_request", level: "none" }, [strong], {}, null, false)).toMatchObject({ decision: "refuse", reason: "unsafe_request" });
    expect(routePolicy(facts, [{ ...strong, paid: true }], { paid: false }, null, false)).toMatchObject({ decision: "refuse", reason: "no_connected_application" });
  });
});
