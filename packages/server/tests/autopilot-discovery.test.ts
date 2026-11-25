/**
 * Autopilot discovery completion: UNCONNECTABLE apps, the consent-gated read-only desktop inspection before any connect, and the
 * report step's preparation (catalog, quota, routing candidates, internal benchmark PLAN that never calls an app). Fake deps only.
 */
import { describe, expect, it, vi } from "vitest";
import { loadState, reconcile, type AutopilotDeps, type DesktopAppRow } from "../src/autopilot/index.js";
import { buildExposure } from "../src/inventory/exposure.js";
import { InventoryService } from "../src/inventory/index.js";
import type { InventoryReport } from "../src/inventory/types.js";
import { makeTestApp } from "./helpers.js";

const NOW = Date.UTC(2026, 10, 22, 9, 0, 0);
const live = () => new AbortController().signal;
const emptyReport = { generatedAt: 0, durationMs: 0, partial: false, machine: {}, runtimes: [], models: [], apps: [], summary: {}, warnings: [], bounds: {} } as unknown as InventoryReport;

function deps(over: Partial<AutopilotDeps> = {}, rows: DesktopAppRow[] = [], consent = false): { d: AutopilotDeps; calls: { inspect: string[]; connect: string[]; bench: string[][] } } {
  const calls = { inspect: [] as string[], connect: [] as string[], bench: [] as string[][] };
  const d: AutopilotDeps = {
    now: () => NOW, log: () => undefined, stateFile: null,
    scanApps: async () => ({
      apps: [
        { id: "agent-a", name: "Agent A", cli: true, desktop: false, installed: true, connectability: "CONNECTABLE", connectabilityNote: "" },
        { id: "gui-only", name: "GUI Only", cli: false, desktop: false, installed: true, connectability: "UNCONNECTABLE", connectabilityNote: "No CLI, local server or UI-Automation entry" },
        { id: "ghost", name: "Ghost", cli: false, desktop: false, installed: false, connectability: "UNCONNECTABLE", connectabilityNote: "not installed" },
      ],
      agents: [{ id: "agent-a", name: "Agent A", ready: true, version: "1" }],
    }),
    inventory: async () => [],
    benchmarks: { lastAttemptAt: () => NOW, hasScore: () => true, refresh: async () => ({ refreshed: [], errors: {}, skipped: true }) },
    level: () => ({ level: "medium", basis: "estimate", unmeasured: false }),
    connections: { view: () => [{ agentId: "agent-a", name: "Agent A", state: "connected" }], connect: async () => undefined },
    desktop: {
      list: () => rows,
      inspect: async (id) => { calls.inspect.push(id); return id === "blank" ? { connectability: "UNCONNECTABLE", reason: "no text and no message box", authState: "unknown" } : id === "login" ? { connectability: "NEEDS_ATTENTION", reason: "sign in", authState: "sign-in-required" } : { connectability: "CONNECTABLE", reason: "ok", authState: "signed-in" }; },
      connect: async (id) => { calls.connect.push(id); return { ok: true, reason: "calibrated" }; },
    },
    desktopConsent: () => consent,
    brain: async () => ({ enabled: false, healthy: null, note: "off" }),
    ...over,
  };
  return { d, calls };
}
const row = (id: string, over: Partial<DesktopAppRow> = {}): DesktopAppRow => ({ id, name: id, installed: true, running: true, allowed: true, ready: false, ...over });
const stepOf = (r: Awaited<ReturnType<typeof reconcile>>, id: string) => r.report.steps.find((s) => s.step === id)!;

describe("UNCONNECTABLE in the autopilot report", () => {
  it("lists installed apps with no control interface and why; an uninstalled one is not listed", async () => {
    const { d } = deps();
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(r.report.facts.unconnectable).toEqual([{ id: "gui-only", name: "GUI Only", why: "No CLI, local server or UI-Automation entry" }]);
  });
});

describe("desktop inspection is consent-gated and runs before any connect", () => {
  it("without consent nothing is inspected or connected", async () => {
    const { d, calls } = deps({}, [row("blank")], false);
    await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(calls.inspect).toEqual([]);
    expect(calls.connect).toEqual([]);
  });
  it("with consent an unreadable window is UNCONNECTABLE and nothing is typed into it; a readable one is then connected", async () => {
    const { d, calls } = deps({}, [row("blank"), row("good")], true);
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(calls.inspect).toEqual(["blank", "good"]);
    expect(calls.connect).toEqual(["good"]);
    expect(r.report.facts.unconnectable?.map((u) => u.id)).toContain("blank");
    expect(stepOf(r, "desktop-wiring").summary).toMatch(/1 of 2 desktop app\(s\) connected.*UNCONNECTABLE/);
  });
  it("a sign-in prompt is reported as waiting for the user, not as UNCONNECTABLE", async () => {
    const { d } = deps({}, [row("login")], true);
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(r.report.facts.signInNeeded.map((s) => s.id)).toContain("login");
    expect((r.report.facts.unconnectable ?? []).map((u) => u.id)).not.toContain("login");
  });
  it("dry run only says it would inspect and connect", async () => {
    const { d, calls } = deps({ dryRun: true }, [row("good")], true);
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(calls.inspect).toEqual([]);
    expect(stepOf(r, "desktop-wiring").summary).toMatch(/would connect good \(each after a read-only inspection/);
  });
});

describe("the report step prepares routing and monitoring without calling anything", () => {
  it("records catalog counts, resting models, routing candidates and the dry-run benchmark plan", async () => {
    const catalog = buildExposure({ report: emptyReport, scan: [], pool: [], desktop: [], providers: [], resting: [], now: NOW });
    const { d } = deps({
      catalog: async () => ({ ...catalog, summary: { applications: 3, unconnectable: 1, providers: 2, models: 10, selectable: 4, availableNow: 8 }, applications: [{ appId: "gui-only", name: "GUI Only", kind: "desktop", installed: true, path: null, version: null, connectability: "UNCONNECTABLE", connectabilityNote: "none", connectionMethod: null, modelSelection: { supported: false, basis: "" }, effortLevels: [], inspection: null, modelCount: 0 }] }),
      quota: () => [{ key: "agent-a/m", until: NOW + 60_000, reason: "daily limit", state: "QUOTA_EXHAUSTED" }, { key: "old/m", until: NOW - 1, reason: "expired" }],
      candidates: async () => [{ app: "agent-a", state: "connected", routable: true, via: "cli_acp" }, { app: "b", state: "no_models", routable: false, via: null }],
      internalBenchPlan: async (ids) => ids.map((id) => ({ label: id, cost: "quota", decision: "run", reason: "" })).concat([{ label: "x", cost: "paid", decision: "skip", reason: "paid" }]),
    });
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    const f = r.report.facts;
    expect(f.catalog).toMatchObject({ models: 10, selectable: 4 });
    expect(f.quota).toEqual([{ key: "agent-a/m", state: "QUOTA_EXHAUSTED", until: NOW + 60_000, reason: "daily limit" }]);
    expect(f.candidates).toEqual({ total: 2, routable: 1, notRoutable: [{ app: "b", state: "no_models" }] });
    expect(f.internalBench).toEqual({ planned: 2, wouldRun: 1, wouldSkip: 1 });
    expect(stepOf(r, "report").summary).toMatch(/internal benchmark planned \(not run\)/);
    expect(stepOf(r, "report").status).toBe("ok");
  });
  it("one failing preparation part does not fail the report", async () => {
    const { d } = deps({ catalog: async () => { throw new Error("boom"); }, quota: () => [] });
    const r = await reconcile(d, loadState(null), {}, { trigger: "manual", force: true, signal: live() });
    expect(stepOf(r, "report").status).toBe("ok");
    expect(stepOf(r, "report").summary).toMatch(/catalog failed/);
    expect(stepOf(r, "report").details.catalogError).toBe("boom");
    expect(r.report.facts.quota).toEqual([]);
  });
});

describe("GET /api/autopilot/catalog and the consent-gated inspect route", () => {
  it("returns applications, providers and models separately on the real server", async () => {
    // The route's only slow part is InventoryService.get(): a REAL scan of this machine's runtimes, models and apps (about 30 s here, more on a
    // loaded machine; that was the cause of the 48 s / 60 s limit runs). This test is about the route's response shape, so the machine scan is
    // faked with an empty report; the scan itself is covered by the inventory tests and the live scripts.
    const scan = vi.spyOn(InventoryService.prototype, "get").mockResolvedValue(emptyReport);
    const t = makeTestApp();
    try {
      const res = await t.app.inject({ method: "GET", url: "/api/autopilot/catalog" });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.applications)).toBe(true);
      expect(Array.isArray(body.providers)).toBe(true);
      expect(Array.isArray(body.models)).toBe(true);
      expect(body.summary).toMatchObject({ models: body.models.length });
      expect(scan).toHaveBeenCalled();
    } finally {
      scan.mockRestore();
      await t.app.close();
    }
  });
  it("inspect is 404 for an unknown app and 403 without consent, and touches nothing", async () => {
    const t = makeTestApp();
    try {
      const unknown = await t.app.inject({ method: "POST", url: "/api/autopilot/desktop/nope/inspect" });
      expect(unknown.statusCode).toBe(404);
      const id = t.ctx.desktop.view()[0]?.id;
      if (id !== undefined) {
        t.ctx.routerSettings.setDesktopAllowed(id, false);
        const denied = await t.app.inject({ method: "POST", url: "/api/autopilot/desktop/" + id + "/inspect" });
        expect(denied.statusCode).toBe(403);
      }
    } finally {
      await t.app.close();
    }
  });
});
