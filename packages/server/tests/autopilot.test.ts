/** Autopilot: the whole run with fake deps (no scan, no network, no window is touched), state, locking, abort, routes and start-up. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Autopilot, loadState, reconcile, requestAutopilotRerun, saveState, waitingFrom, type AutopilotDeps, type DesktopAppRow, type DesktopService, type RunCache } from "../src/autopilot/index.js";
import { registerAutopilotRoutes } from "../src/autopilot/routes.js";
import { setAutopilotRerun } from "../src/autopilot/trigger.js";
import type { ServerContext } from "../src/context.js";
import type { InventoryService } from "../src/inventory/index.js";
import { makeTestApp } from "./helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-test-"));
const H = 3_600_000;

interface Fake {
  deps: AutopilotDeps;
  clock: { t: number };
  calls: { scan: number; inventory: number; refresh: number; connect: string[]; desktopConnect: string[]; brain: number };
  set: { consent: boolean; models: Array<{ id: string; efforts: string[] }>; refreshErrors: Record<string, string>; refreshThrows: boolean; desktopRows: DesktopAppRow[]; connState: Record<string, string>; scores: Set<string>; lastAttempt: number | null };
}

function fake(over: Partial<AutopilotDeps> = {}, stateFile: string | null = null): Fake {
  const clock = { t: Date.UTC(2026, 10, 17, 9, 0, 0) };
  const calls: Fake["calls"] = { scan: 0, inventory: 0, refresh: 0, connect: [], desktopConnect: [], brain: 0 };
  const set: Fake["set"] = {
    consent: false, models: [{ id: "alpha-pro", efforts: ["low", "high"] }, { id: "mystery-x", efforts: [] }], refreshErrors: {}, refreshThrows: false, connState: {}, scores: new Set(["alpha-pro"]), lastAttempt: null,
    desktopRows: [{ id: "chatbox", name: "Chatbox", installed: true, running: true, allowed: true, ready: false }],
  };
  const desktop: DesktopService = {
    list: () => set.desktopRows,
    connect: async (id) => { calls.desktopConnect.push(id); return { ok: true, reason: "calibrated" }; },
  };
  const deps: AutopilotDeps = {
    now: () => clock.t,
    log: () => undefined,
    stateFile,
    scanApps: async () => {
      calls.scan += 1;
      return { apps: [{ id: "agent-a", name: "Agent A", cli: true, desktop: false, installed: true }, { id: "chatbox", name: "Chatbox", cli: false, desktop: true, installed: true }], agents: [{ id: "agent-a", name: "Agent A", ready: true, version: "1.0" }] };
    },
    inventory: async () => { calls.inventory += 1; return [{ appId: "agent-a", appName: "Agent A", efforts: ["low", "high"], models: set.models }]; },
    benchmarks: {
      lastAttemptAt: () => set.lastAttempt,
      hasScore: (id) => set.scores.has(id),
      refresh: async () => {
        calls.refresh += 1;
        set.lastAttempt = clock.t;
        if (set.refreshThrows) throw new Error("network down");
        const failed = Object.keys(set.refreshErrors);
        return { refreshed: failed.length > 0 ? [] : ["epoch-eci", "aider"], errors: set.refreshErrors, skipped: false };
      },
    },
    level: (_key, modelId) => (set.scores.has(modelId) ? { level: "high", basis: "benchmark", unmeasured: false } : { level: "medium", basis: "estimate", unmeasured: modelId === "mystery-x" }),
    connections: {
      view: () => Object.entries(set.connState).map(([agentId, state]) => ({ agentId, name: agentId, state })),
      connect: async (a) => { calls.connect.push(a.id); set.connState[a.id] = "connected"; },
    },
    desktop,
    desktopConsent: () => set.consent,
    brain: async () => { calls.brain += 1; return { enabled: true, healthy: true, note: "OpenClaw Gateway healthy" }; },
    ...over,
  };
  return { deps, clock, calls, set };
}

const live = () => new AbortController().signal;
const run = (f: Fake, state: ReturnType<typeof loadState>, cache: RunCache = {}, force = false, signal = live()) => reconcile(f.deps, state, cache, { trigger: "manual", force, signal });
const step = (r: Awaited<ReturnType<typeof run>>, id: string) => r.report.steps.find((s) => s.step === id)!;

afterEach(() => setAutopilotRerun(null));

describe("autopilot run", () => {
  it("runs every step in order and each reports status, time, summary and details", async () => {
    const f = fake();
    const r = await run(f, loadState(null));
    expect(r.report.steps.map((s) => s.step)).toEqual(["scan", "inventory", "benchmarks", "levels", "cli-wiring", "desktop-wiring", "brain", "report"]);
    for (const s of r.report.steps) {
      expect(["ok", "skipped", "failed"]).toContain(s.status);
      expect(typeof s.durationMs).toBe("number");
      expect(s.summary.length).toBeGreaterThan(5);
      expect(typeof s.details).toBe("object");
    }
    expect(r.report.steps.filter((s) => s.status === "failed")).toEqual([]);
    expect(step(r, "scan").status).toBe("ok");
    expect(step(r, "benchmarks").status).toBe("ok");
    expect(step(r, "levels").summary).toMatch(/2 models: 1 measured, 0 estimated, 1 unmeasured/);
    expect(f.calls.connect).toEqual(["agent-a"]);
    expect(step(r, "desktop-wiring").status).toBe("skipped");
    expect(step(r, "brain").status).toBe("ok");
  });

  it("cli-wiring reports the state as it stands when a probe is still running (a probe capped like the live wiring)", async () => {
    const { waitAtMost } = await import("../src/autopilot/live.js");
    const f = fake();
    // An agent answering through its own model took minutes live; the live wiring caps the wait and the probe continues in the background.
    f.deps.connections = {
      view: f.deps.connections.view,
      connect: (a) => { f.calls.connect.push(a.id); f.set.connState[a.id] = "testing"; return waitAtMost(new Promise(() => undefined), 10); },
    };
    const r = await reconcile(f.deps, loadState(null), {}, { trigger: "startup", signal: live() });
    expect(step(r, "cli-wiring").status).toBe("ok");
    expect(step(r, "cli-wiring").summary).toMatch(/still testing/);
    expect(f.calls.connect).toEqual(["agent-a"]);
  });

  it("waitAtMost resolves with the work's value, or undefined after the cap, and never rejects", async () => {
    const { waitAtMost } = await import("../src/autopilot/live.js");
    await expect(waitAtMost(Promise.resolve("done"), 1000)).resolves.toBe("done");
    await expect(waitAtMost(Promise.reject(new Error("boom")), 1000)).resolves.toBeUndefined();
    await expect(waitAtMost(new Promise(() => undefined), 20)).resolves.toBeUndefined();
  });

  it("a failing step does not stop the others", async () => {
    const f = fake({ inventory: async () => { throw new Error("inventory exploded"); } });
    const r = await run(f, loadState(null));
    expect(step(r, "inventory").status).toBe("failed");
    expect(step(r, "inventory").summary).toMatch(/inventory exploded/);
    expect(r.report.steps).toHaveLength(8);
    expect(step(r, "brain").status).toBe("ok");
    expect(step(r, "report").status).toBe("ok");
    expect(step(r, "cli-wiring").status).toBe("ok");
  });

  it("finishes when every benchmark source fails, without blocking", async () => {
    const f = fake();
    f.set.refreshErrors = { "epoch-eci": "HTTP 503", aider: "timeout" };
    const r = await run(f, loadState(null));
    expect(step(r, "benchmarks").status).toBe("failed");
    expect(step(r, "benchmarks").summary).toMatch(/every public source failed/);
    expect(step(r, "levels").status).toBe("ok");
    expect(step(r, "brain").status).toBe("ok");
    const t = fake({}, null);
    t.set.refreshThrows = true;
    const r2 = await run(t, loadState(null));
    expect(step(r2, "benchmarks").status).toBe("failed");
    expect(r2.report.steps).toHaveLength(8);
  });

  it("a source failing repeatedly becomes a waiting item", async () => {
    const f = fake();
    f.set.refreshErrors = { aider: "HTTP 500" };
    let state = loadState(null);
    for (let i = 0; i < 3; i += 1) {
      f.clock.t += 25 * H;
      state = (await run(f, state)).state;
    }
    expect(state.sourceFailures.aider).toBe(3);
    const last = state.lastReport!;
    expect(last.facts.failingSources[0]).toMatchObject({ id: "aider", failures: 3 });
    expect(waitingFrom(last.facts, true).some((w) => w.kind === "source-failing" && /aider/.test(w.text))).toBe(true);
  });

  it("detects new apps and models across two runs through the state file", async () => {
    const dir = tmp();
    const file = path.join(dir, "autopilot-state.json");
    const f = fake({}, file);
    const first = await run(f, loadState(file));
    expect(first.report.new.firstRun).toBe(true);
    expect(first.report.new.apps.map((a) => a.id).sort()).toEqual(["agent-a", "chatbox"]);
    expect(first.report.new.models.map((m) => m.key).sort()).toEqual(["agent-a/alpha-pro", "agent-a/mystery-x"]);
    expect(first.report.new.models.find((m) => m.modelId === "alpha-pro")).toMatchObject({ level: "high", basis: "measured" });
    expect(first.report.new.models.find((m) => m.modelId === "mystery-x")).toMatchObject({ basis: "unmeasured" });

    // a new process reads the file: nothing is new, until a model appears
    const second = await reconcile(f.deps, loadState(file), {}, { trigger: "schedule", force: true, signal: live() });
    expect(second.report.new.firstRun).toBe(false);
    expect(second.report.new.apps).toEqual([]);
    expect(second.report.new.models).toEqual([]);
    f.set.models = [...f.set.models, { id: "beta-new", efforts: [] }];
    const third = await reconcile(f.deps, loadState(file), {}, { trigger: "schedule", force: true, signal: live() });
    expect(third.report.new.models.map((m) => m.key)).toEqual(["agent-a/beta-new"]);
    expect(third.report.new.models[0]!.basis).toBe("estimated");
    expect(loadState(file).models["agent-a/beta-new"]!.firstSeen).toBeGreaterThan(0);
    expect(loadState(file).lastReport!.steps).toHaveLength(8);
  });

  it("skips fresh work and refreshes benchmarks only when stale or a new model is unmeasured", async () => {
    const f = fake();
    const cache: RunCache = {};
    let state = (await run(f, loadState(null), cache)).state;
    expect(f.calls).toMatchObject({ scan: 1, inventory: 1, refresh: 1 });
    f.clock.t += 5 * 60_000;
    const r2 = await reconcile(f.deps, state, cache, { trigger: "schedule", signal: live() });
    state = r2.state;
    expect(step(r2, "scan").status).toBe("skipped");
    expect(step(r2, "inventory").status).toBe("skipped");
    expect(step(r2, "benchmarks").status).toBe("skipped");
    expect(step(r2, "levels").status).toBe("ok");
    expect(f.calls).toMatchObject({ scan: 1, inventory: 1, refresh: 1 });
    // Run Now ignores freshness for scan and inventory, but benchmarks stay fresh
    const r3 = await reconcile(f.deps, state, cache, { trigger: "manual", force: true, signal: live() });
    state = r3.state;
    expect(f.calls).toMatchObject({ scan: 2, inventory: 2, refresh: 1 });
    // a new unmeasured model, more than an hour after the last attempt, refreshes early
    f.clock.t += 2 * H;
    f.set.models = [...f.set.models, { id: "fresh-unknown", efforts: [] }];
    const r4 = await reconcile(f.deps, state, cache, { trigger: "schedule", force: true, signal: live() });
    expect(step(r4, "benchmarks").summary).toMatch(/new model/);
    expect(f.calls.refresh).toBe(2);
    // stale after 24 h
    f.clock.t += 25 * H;
    const r5 = await reconcile(f.deps, r4.state, cache, { trigger: "schedule", force: true, signal: live() });
    expect(step(r5, "benchmarks").summary).toMatch(/older than 24 h/);
    expect(f.calls.refresh).toBe(3);
  });

  it("keeps the saved scan and inventory across a restart: a new Autopilot within 3 h does not walk the machine again", async () => {
    const file = path.join(tmp(), "autopilot-state.json");
    const f = fake({}, file);
    const first = await new Autopilot(f.deps).run("startup").done;
    expect(first?.steps.find((s) => s.step === "scan")?.status).toBe("ok");
    expect(f.calls.scan).toBe(1);
    // Restart: a new instance reads the state file; its scheduled run reuses the saved scan and inventory.
    const g = fake({}, file);
    const restarted = new Autopilot(g.deps);
    const second = await restarted.run("schedule").done;
    expect(g.calls.scan).toBe(0);
    expect(g.calls.inventory).toBe(0);
    expect(second?.steps.find((s) => s.step === "scan")?.status).toBe("skipped");
    expect(second?.steps.find((s) => s.step === "inventory")?.status).toBe("skipped");
    // Run Now still looks at the machine afresh.
    await restarted.run("manual").done;
    expect(g.calls.scan).toBe(1);
    expect(g.calls.inventory).toBe(1);
  });

  it("wires only new or changed CLI agents, never an unchanged one", async () => {
    const f = fake();
    let state = (await run(f, loadState(null))).state;
    expect(f.calls.connect).toEqual(["agent-a"]);
    const again = await reconcile(f.deps, state, {}, { trigger: "schedule", force: true, signal: live() });
    state = again.state;
    expect(f.calls.connect).toEqual(["agent-a"]);
    expect(step(again, "cli-wiring").status).toBe("skipped");
    const base = f.deps.scanApps;
    f.deps.scanApps = async () => { const s = await base(); return { ...s, agents: s.agents.map((a) => ({ ...a, version: "2.0" })) }; };
    await reconcile(f.deps, state, {}, { trigger: "schedule", force: true, signal: live() });
    expect(f.calls.connect).toEqual(["agent-a", "agent-a"]);
  });

  it("a not-signed-in app is listed as waiting", async () => {
    const f = fake();
    f.set.connState["agent-a"] = "not signed in";
    f.deps.connections.connect = async () => undefined;
    const r = await run(f, loadState(null));
    expect(r.report.facts.signInNeeded).toEqual([{ id: "agent-a", name: "Agent A" }]);
    expect(waitingFrom(r.report.facts, false).map((w) => w.kind)).toEqual(["sign-in"]); // owner-approved spec change: desktop control is on by default, nothing asks
  });

  it("the desktop step is skipped without consent and drives nothing; with consent it connects only switched-on running apps", async () => {
    const f = fake();
    const off = await run(f, loadState(null));
    expect(step(off, "desktop-wiring")).toMatchObject({ status: "skipped" });
    expect(step(off, "desktop-wiring").summary).toMatch(/switched off/); // owner-approved spec change: desktop control is on by default, nothing asks
    expect(f.calls.desktopConnect).toEqual([]);
    expect(off.report.facts.desktopApps).toBe(1);
    expect(waitingFrom(off.report.facts, false).some((w) => w.kind === "desktop-consent")).toBe(false); // owner-approved spec change: desktop control is on by default, nothing asks
    expect(waitingFrom(off.report.facts, true).some((w) => w.kind === "desktop-consent")).toBe(false);

    f.set.consent = true;
    f.set.desktopRows = [
      { id: "chatbox", name: "Chatbox", installed: true, running: true, allowed: true, ready: false },
      { id: "switched-off", name: "Off", installed: true, running: true, allowed: false, ready: false },
      { id: "closed", name: "Closed", installed: true, running: false, allowed: true, ready: false },
      { id: "done", name: "Done", installed: true, running: true, allowed: true, ready: true },
    ];
    const on = await reconcile(f.deps, off.state, {}, { trigger: "manual", force: true, signal: live() });
    expect(step(on, "desktop-wiring").status).toBe("ok");
    // Run now also opens one that is closed; one the user switched off is left alone and named as such.
    expect(f.calls.desktopConnect).toEqual(["chatbox", "closed"]);
    expect(step(on, "desktop-wiring").summary).toMatch(/1 switched off in Routing > Apps/);
    // The user asked again: tried again at once. By itself it waits an hour, and leaves a closed app closed.
    await reconcile(f.deps, on.state, {}, { trigger: "manual", force: true, signal: live() });
    expect(f.calls.desktopConnect).toEqual(["chatbox", "closed", "chatbox", "closed"]);
    const timer = await reconcile(f.deps, on.state, {}, { trigger: "schedule", force: true, signal: live() });
    expect(step(timer, "desktop-wiring").status).toBe("skipped");
    expect(f.calls.desktopConnect).toHaveLength(4);
  });

  it("reports the desktop driver as not available when there is none, and dry run only says what it would do", async () => {
    const none = fake({ desktop: null });
    const r = await run(none, loadState(null));
    expect(step(r, "desktop-wiring")).toMatchObject({ status: "skipped", summary: "desktop driver not available" });
    const dry = fake({ dryRun: true });
    dry.set.consent = true;
    const d = await run(dry, loadState(null));
    expect(dry.calls.connect).toEqual([]);
    expect(dry.calls.desktopConnect).toEqual([]);
    expect(step(d, "cli-wiring").summary).toMatch(/dry run: would connect Agent A/);
    expect(step(d, "desktop-wiring").summary).toMatch(/dry run: would connect Chatbox/);
  });

  it("a torn or foreign state file is ignored; writes are atomic", async () => {
    const dir = tmp();
    const file = path.join(dir, "autopilot-state.json");
    fs.writeFileSync(file, '{"version":1,"lastRunAt":12,"apps":{"a":');
    expect(loadState(file).lastRunAt).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ version: 99, apps: { x: 1 } }));
    expect(Object.keys(loadState(file).apps)).toEqual([]);
    const f = fake({}, file);
    await run(f, loadState(file));
    expect(loadState(file).lastRunAt).not.toBeNull();
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    saveState(file, loadState(file));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(1);
  });

  it("an abort stops the remaining steps and does not save state", async () => {
    const dir = tmp();
    const file = path.join(dir, "autopilot-state.json");
    const ctl = new AbortController();
    const f = fake({}, file);
    f.deps.inventory = () => new Promise(() => undefined); // never answers
    const p = reconcile(f.deps, loadState(file), {}, { trigger: "manual", signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    const r = await p;
    expect(step(r, "scan").status).toBe("ok");
    expect(step(r, "inventory").status).toBe("skipped");
    expect(r.report.steps.slice(2).every((s) => s.status === "skipped")).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a step that takes too long fails on its own", async () => {
    const f = fake({ timeoutMs: { brain: 30 } });
    f.deps.brain = () => new Promise(() => undefined);
    const r = await run(f, loadState(null));
    expect(step(r, "brain").status).toBe("failed");
    expect(step(r, "brain").summary).toMatch(/longer than/);
    expect(step(r, "report").status).toBe("ok");
  });
});

describe("autopilot loop", () => {
  it("one run at a time: a second request joins the first", async () => {
    const f = fake();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const scan = f.deps.scanApps;
    f.deps.scanApps = async () => { await gate; return scan(); };
    const ap = new Autopilot(f.deps);
    const a = ap.run("manual");
    const b = ap.run("manual");
    expect(a.started).toBe(true);
    expect(b.started).toBe(false);
    expect(ap.running).toBe(true);
    expect(ap.status().running).toBe(true);
    release();
    const [ra, rb] = await Promise.all([a.done, b.done]);
    expect(ra).toBe(rb);
    expect(f.calls.scan).toBe(1);
    expect(ap.running).toBe(false);
    expect(ap.status().report).not.toBeNull();
    expect(ap.status().new!.firstRun).toBe(true);
  });

  it("abort() stops the run and the loop never throws", async () => {
    const f = fake();
    f.deps.scanApps = () => new Promise(() => undefined);
    const ap = new Autopilot(f.deps);
    const r = ap.run("manual");
    expect(ap.abort()).toBe(true);
    expect(await r.done).toBeNull();
    expect(ap.running).toBe(false);
    const crash = new Autopilot(fake({ now: () => { throw new Error("clock broke"); } }).deps);
    expect(await crash.run("manual").done).toBeNull();
    expect(crash.running).toBe(false);
  });

  it("the first run waits for the CLI connection, then the delay; later runs follow the interval", async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      const ap = new Autopilot(f.deps, { startDelayMs: 1000, intervalMs: 60_000 });
      let connected!: () => void;
      const after = new Promise<void>((r) => { connected = r; });
      ap.schedule(after);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.calls.scan).toBe(0); // the CLI connection has not finished
      connected();
      await vi.advanceTimersByTimeAsync(500);
      expect(f.calls.scan).toBe(0); // still inside the delay
      await vi.advanceTimersByTimeAsync(600);
      expect(f.calls.scan).toBe(1);
      expect(ap.status().scheduled).toBe(true);
      expect(ap.status().nextRunAt).not.toBeNull();
      await vi.advanceTimersByTimeAsync(61_000);
      // A scheduled run within the freshness window reuses the saved scan and inventory: no second walk of the machine.
      expect(f.calls.scan).toBe(1);
      expect(f.calls.inventory).toBe(1);
      expect(ap.status().report?.trigger).toBe("schedule");
      // Once the saved results are stale, the next scheduled run scans again.
      f.clock.t += 3 * H + 1;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(f.calls.scan).toBe(2);
      ap.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(f.calls.scan).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("no usable candidate triggers one throttled re-run, only once scheduled", async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      const ap = new Autopilot(f.deps, { startDelayMs: 100, intervalMs: 3_600_000, rerunGapMs: 5 * 60_000 });
      expect(ap.requestRerun()).toBe(false); // not scheduled: tests and scripts never re-run by themselves
      ap.schedule();
      await vi.advanceTimersByTimeAsync(200);
      expect(f.calls.scan).toBe(1);
      f.clock.t += 60_000;
      expect(ap.requestRerun()).toBe(false); // throttled
      f.clock.t += 10 * 60_000;
      expect(ap.requestRerun()).toBe(true);
      expect(ap.requestRerun()).toBe(false); // already running
      await vi.advanceTimersByTimeAsync(10);
      ap.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requestAutopilotRerun never throws, with or without a handler", () => {
    expect(() => requestAutopilotRerun()).not.toThrow();
    setAutopilotRerun(() => { throw new Error("boom"); });
    expect(() => requestAutopilotRerun()).not.toThrow();
  });
});

describe("autopilot routes", () => {
  async function routes(f: Fake) {
    const app = Fastify();
    const consent = { value: false };
    const ctx = { routerSettings: { setDesktopConsent: (on: boolean) => { consent.value = on; f.set.consent = on; } } } as unknown as ServerContext;
    const ap = registerAutopilotRoutes(app, ctx, {} as InventoryService, f.deps);
    await app.ready();
    return { app, ap, consent };
  }

  it("GET is honest before the first run", async () => {
    const f = fake();
    const { app } = await routes(f);
    const body = (await app.inject({ method: "GET", url: "/api/autopilot" })).json();
    expect(body).toMatchObject({ scheduled: false, running: false, desktopConsent: false, lastRunAt: null, nextRunAt: null, report: null, new: null, waiting: [] });
    expect(f.calls.scan).toBe(0);
    await app.close();
  });

  it("POST /run returns at once, then GET shows the report, what is new and what waits", async () => {
    const f = fake();
    const { app, ap } = await routes(f);
    const res = await app.inject({ method: "POST", url: "/api/autopilot/run" });
    expect(res.statusCode).toBe(202);
    expect(res.json().started).toBe(true);
    const again = await app.inject({ method: "POST", url: "/api/autopilot/run" });
    expect(again.json().started).toBe(false);
    await ap.run("manual").done;
    const body = (await app.inject({ method: "GET", url: "/api/autopilot" })).json();
    expect(body.report.steps).toHaveLength(8);
    expect(body.new.models.length).toBe(2);
    expect(body.waiting.map((w: { kind: string }) => w.kind)).not.toContain("desktop-consent"); // owner-approved spec change: desktop control is on by default, nothing asks
    expect(body.lastRunAt).toBeGreaterThan(0);
    await app.close();
  });

  it("PUT /consent stores the consent and rejects anything else", async () => {
    const f = fake();
    const { app, consent } = await routes(f);
    const ok = await app.inject({ method: "PUT", url: "/api/autopilot/consent", payload: { desktop: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().desktopConsent).toBe(true);
    expect(consent.value).toBe(true);
    const bad = await app.inject({ method: "PUT", url: "/api/autopilot/consent", payload: { desktop: "yes" } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
    const extra = await app.inject({ method: "PUT", url: "/api/autopilot/consent", payload: { desktop: false, apps: ["x"] } });
    expect(extra.statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });
});

describe("autopilot at start-up", () => {
  it("the real server builds with the routes, starts nothing, and drives nothing before consent", async () => {
    const t = makeTestApp();
    try {
      const res = await t.app.inject({ method: "GET", url: "/api/autopilot" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ scheduled: false, running: false, desktopConsent: true, lastRunAt: null, report: null }); // owner-approved spec change: desktop control is on by default, nothing asks
      expect(t.ctx.routerSettings.desktopConsent).toBe(true);
    } finally {
      await t.app.close();
    }
  });

  it("scheduling returns at once, waits for the connection step, and never touches a desktop app without consent", async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      const ap = new Autopilot(f.deps, { startDelayMs: 10, intervalMs: 1000 });
      const started = Date.now();
      ap.schedule(new Promise(() => undefined)); // the CLI connection never finishes
      expect(Date.now() - started).toBeLessThan(50);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.calls.scan).toBe(0);
      ap.stop();

      const g = fake();
      const bp = new Autopilot(g.deps, { startDelayMs: 10, intervalMs: 1000 });
      bp.schedule(Promise.resolve());
      await vi.advanceTimersByTimeAsync(5000);
      // The loop runs on its interval, but the saved scan is fresh: the machine is walked once, not on every pass.
      expect(g.calls.scan).toBe(1);
      expect(bp.status().lastRunAt).toBeGreaterThan(0);
      expect(g.calls.desktopConnect).toEqual([]);
      g.set.consent = true;
      await vi.advanceTimersByTimeAsync(2500);
      expect(g.calls.desktopConnect).toEqual(["chatbox"]);
      bp.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
