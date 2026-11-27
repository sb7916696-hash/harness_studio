/**
 * Rests that survive a restart (Router.useRestFile), plain-words quota phrases (availability.ts), and `needs sign-in` for an agent
 * whose every way failed on an account problem (connect.ts). The end-to-end restart is in tests/recovery-flow.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CLI_AGENTS, defFromHelp } from "../src/agents.js";
import { ModelPool } from "../src/model-pool.js";
import { classifyUnavailable } from "../src/router/availability.js";
import { Connections, signInProblem } from "../src/router/connect.js";
import { Router } from "../src/router/index.js";
import type { Runner } from "../src/router/transports.js";

const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rests-test-"));
  roots.push(d);
  return d;
};
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

describe("rests are kept across a restart", () => {
  const T = Date.UTC(2026, 10, 9, 12);
  const router = (file: string, now: () => number) => {
    const r = new Router(new ModelPool(null, {}), { now });
    r.useRestFile(file);
    return r;
  };

  it("a quota rest is back after an in-process restart, with its state, reason and time", () => {
    const file = path.join(tmp(), "router-rests.json");
    const a = router(file, () => T);
    a.rest("codex/a-1", 60 * 60_000, "QUOTA_EXHAUSTED: daily limit", "QUOTA_EXHAUSTED");
    a.rest("opencode/*", 30 * 60_000, "AUTH: not signed in", "AUTH");
    const b = router(file, () => T + 1000);
    expect(b.resting().map((r) => r.key).sort()).toEqual(["codex/a-1", "opencode/*"]);
    expect(b.restOf("codex/a-1")).toMatchObject({ until: T + 60 * 60_000, reason: "QUOTA_EXHAUSTED: daily limit", state: "QUOTA_EXHAUSTED" });
    // An account-wide rest still covers each of its models.
    expect(b.restOf("opencode/some-model")?.state).toBe("AUTH");
  });

  it("a fresh answer lifts a sign-in rest, and only that kind", () => {
    const r = router(path.join(tmp(), "router-rests.json"), () => T);
    r.rest("a/*", 60 * 60_000, "AUTH: Authentication required", "AUTH");
    r.rest("b/*", 60 * 60_000, "QUOTA_EXHAUSTED: daily limit", "QUOTA_EXHAUSTED");
    r.wakeSignIn("a");
    r.wakeSignIn("b");
    expect(r.resting().map((x) => x.key)).toEqual(["b/*"]);
  });

  it("expired entries are dropped on load, and the file is rewritten without them", () => {
    const file = path.join(tmp(), "router-rests.json");
    const a = router(file, () => T);
    a.rest("a/x", 60_000, "BUSY: x", "BUSY");
    a.rest("b/y", 3 * 60 * 60_000, "QUOTA_EXHAUSTED: y", "QUOTA_EXHAUSTED");
    const later = router(file, () => T + 2 * 60 * 60_000);
    expect(later.resting().map((r) => r.key)).toEqual(["b/y"]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).rests.map((r: { key: string }) => r.key)).toEqual(["b/y"]);
  });

  it("a torn or corrupt file is ignored: no crash, no rests", () => {
    const dir = tmp();
    const file = path.join(dir, "router-rests.json");
    const a = router(file, () => T);
    a.rest("a/x", 60 * 60_000, "QUOTA_EXHAUSTED: x", "QUOTA_EXHAUSTED");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 25));
    expect(router(file, () => T).resting()).toEqual([]);
    fs.writeFileSync(file, "[1,2,3]");
    expect(router(file, () => T).resting()).toEqual([]);
    // And the next rest writes a good file again.
    const c = router(file, () => T);
    c.rest("a/y", 60 * 60_000, "x", "BUSY");
    expect(router(file, () => T).resting().map((r) => r.key)).toEqual(["a/y"]);
  });

  it("only rests are persisted: junk entries are dropped, unknown fields and states are not kept", () => {
    const file = path.join(tmp(), "router-rests.json");
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      secret: "should-not-survive",
      rests: [
        { key: "good/a", until: T + 60_000, reason: "BUSY: ok", state: "BUSY", token: "sk-should-not-survive" },
        { key: "nostate/a", until: T + 60_000, reason: "failed: x", state: "MADE_UP" },
        { key: "", until: T + 60_000, reason: "x" },
        { key: "bad/until", until: "soon", reason: "x" },
        { key: "bad/reason", until: T + 60_000 },
        { until: T + 60_000, reason: "no key" },
        null,
        "text",
      ],
    }));
    const r = router(file, () => T);
    expect(r.resting().map((x) => x.key).sort()).toEqual(["good/a", "nostate/a"]);
    expect(r.restOf("nostate/a")?.state).toBeUndefined();
    r.rest("c/d", 60_000, "x");
    const written = fs.readFileSync(file, "utf8");
    expect(written).not.toContain("should-not-survive");
    expect(written).not.toContain("MADE_UP");
    expect(JSON.parse(written).rests.map((x: { key: string }) => x.key).sort()).toEqual(["c/d", "good/a", "nostate/a"]);
  });

  it("waking a model removes it from the file too", () => {
    const file = path.join(tmp(), "router-rests.json");
    const a = router(file, () => T);
    a.rest("a/x", 60 * 60_000, "x", "BUSY");
    a.wake("a/x");
    expect(router(file, () => T).resting()).toEqual([]);
  });

  it("no file given: rests stay in memory only", () => {
    const r = new Router(new ModelPool(null, {}), { now: () => T });
    r.rest("a/x", 60_000, "x");
    expect(r.resting().length).toBe(1);
  });
});

describe("plain quota phrases are a used-up allowance or a limit, never 'busy'", () => {
  const NOW = Date.UTC(2026, 10, 9, 12);
  const quota = [
    "You have reached your usage limit",
    "Usage limit exceeded for this account",
    "You've hit the limit for today. Try again tomorrow.",
    "Daily limit reached",
    "daily limit",
    "Quota exceeded for this project",
    "Your quota has been exceeded",
    "You exceeded your quota",
  ];
  for (const phrase of quota) {
    it("quota: " + JSON.stringify(phrase), () => {
      const u = classifyUnavailable({ detail: phrase }, NOW);
      expect(u?.state).toBe("QUOTA_EXHAUSTED");
      expect(u!.until).toBeGreaterThan(NOW);
      expect(u!.basis).toBe("assumed");
    });
  }
  it("out of credits: the account's allowance (billing), set aside for hours, not busy", () => {
    const u = classifyUnavailable({ detail: "You are out of credits" }, NOW);
    expect(u?.state).toBe("BILLING_REQUIRED");
    expect(u!.until).toBeGreaterThan(NOW + 60 * 60_000);
  });
  it("too many requests: a rate limit with a wait, not busy", () => {
    const u = classifyUnavailable({ detail: "Too many requests, slow down" }, NOW);
    expect(u?.state).toBe("RATE_LIMITED");
    expect(u!.until).toBeGreaterThan(NOW);
  });
  it("a per-minute 'rate limit exceeded' is still a rate limit, not a quota", () => {
    expect(classifyUnavailable({ detail: "Rate limit exceeded: retry in 20s" }, NOW)?.state).not.toBe("QUOTA_EXHAUSTED");
  });
  it("real busy states stay busy, and an ordinary error is no availability problem", () => {
    expect(classifyUnavailable({ detail: "The model is overloaded, high demand" }, NOW)?.state).toBe("BUSY");
    expect(classifyUnavailable({ detail: "SyntaxError: unexpected token" }, NOW)).toBeNull();
  });
});

describe("needs sign-in: every way failed on an account problem", () => {
  const HELP = `Usage of sitool:
  --mode   Set the agent execution mode (accept-edits, auto, plan)
  --print  Run a single prompt non-interactively`;
  const def = defFromHelp("sitool", HELP)!;
  if (!CLI_AGENTS.some((d) => d.id === def.id)) CLI_AGENTS.push(def);
  const agent = { id: def.id, name: "SiTool", ready: true, version: "1.0" };
  const failing = (stderr: string): Runner => async function* () {
    yield { type: "exit", code: 1, stderr };
  };
  const connect = (stderr: string) => new Connections(null, { run: failing(stderr), help: async () => HELP, locate: async () => "C:/fake/sitool.exe" }).connect(agent);

  for (const stderr of [
    "Error: OAuth token expired. Re-authenticate with `sitool auth`.",
    "ANTHROPIC_API_KEY is missing. Set it to continue.",
    "No API key found; run sitool login first",
    "Error 401 from the server",
    "Please sign in to continue",
    "authentication error: credentials invalid",
  ]) {
    it("says needs sign-in with the agent's own words: " + JSON.stringify(stderr), async () => {
      const c = await connect(stderr);
      expect(c.state).toBe("needs sign-in");
      expect(c.note.startsWith("Needs sign-in: ")).toBe(true);
      expect(c.note).toContain(stderr.slice(0, 30));
      expect(c.hasUsableQuota).toBe(false);
    });
  }

  it("any other failure is still 'no way found'", async () => {
    const c = await connect("Error: unknown flag --print");
    expect(c.state).toBe("no way found");
  });

  it("signInProblem: null when a way worked, when nothing was tried, or when the errors are not about the account", () => {
    expect(signInProblem([])).toBeNull();
    expect(signInProblem([{ ok: true }, { ok: false, error: "not signed in" }])).toBeNull();
    expect(signInProblem([{ ok: false, error: "segfault" }])).toBeNull();
    expect(signInProblem([{ ok: false, error: "segfault" }, { ok: false, error: "  Not   logged in  \n please login " }])).toBe("Not logged in please login");
    expect(signInProblem([{ ok: false, error: "unauthorized: " + "x".repeat(400) }])!.length).toBe(160);
  });
});
