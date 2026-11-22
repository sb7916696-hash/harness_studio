/**
 * One reconcile run: ordered steps, each failing on its own (a failed step never stops the others). Nothing here
 * drives a desktop app without the user's consent, uses the terminal path, sends a real prompt or spends paid quota.
 */
import { saveState } from "./state.js";
import {
  BENCHMARK_FRESH_MS, BENCHMARK_RETRY_MS, DEFAULT_TIMEOUTS, DESKTOP_RETRY_MS, FAILING_SOURCE_AFTER, INVENTORY_FRESH_MS, SCAN_FRESH_MS,
  type AutopilotDeps, type AutopilotState, type CliAgentRef, type InventoryApp, type LevelCounts, type NewSince, type Report, type ReportFacts,
  type ScanOutput, type StepId, type StepResult, type Trigger,
} from "./types.js";

/** In-memory results of earlier runs, used when a step is fresh and skipped. Lost on restart (then the step runs). */
export interface RunCache {
  scan?: { at: number; out: ScanOutput };
  inventory?: { at: number; out: InventoryApp[] };
}

export interface RunOptions {
  trigger: Trigger;
  /** Run Now: ignore freshness of the scan and inventory (benchmarks are never forced). */
  force?: boolean;
  signal: AbortSignal;
}

class Aborted extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number, signal: AbortSignal, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Aborted("aborted"));
    const timer = setTimeout(() => { cleanup(); reject(new Error(label + " took longer than " + Math.round(ms / 1000) + " s")); }, ms);
    const onAbort = () => { cleanup(); reject(new Aborted("aborted")); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then((v) => { cleanup(); resolve(v); }, (e: unknown) => { cleanup(); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

export async function reconcile(deps: AutopilotDeps, state: AutopilotState, cache: RunCache, opts: RunOptions): Promise<{ report: Report; state: AutopilotState }> {
  const startedAt = deps.now();
  const firstRun = state.lastRunAt === null && Object.keys(state.apps).length === 0 && Object.keys(state.models).length === 0;
  const steps: StepResult[] = [];
  const next: AutopilotState = { ...state, apps: { ...state.apps }, models: { ...state.models }, stepSuccess: { ...state.stepSuccess }, sourceFailures: { ...state.sourceFailures }, desktopAttempts: { ...state.desktopAttempts } };
  const fresh = (step: StepId, ms: number): boolean => opts.force !== true && (state.stepSuccess[step] ?? 0) > 0 && startedAt - (state.stepSuccess[step] ?? 0) < ms;
  const newSince: NewSince = { firstRun, apps: [], models: [] };
  const counts: LevelCounts = { total: 0, measured: 0, estimated: 0, unmeasured: 0, manual: 0 };
  const facts: ReportFacts = { desktopApps: 0, signInNeeded: [], failingSources: [] };
  let scan: ScanOutput = cache.scan?.out ?? { apps: [], agents: [] };
  let inventory: InventoryApp[] = cache.inventory?.out ?? [];
  let newModelsUnmeasured = 0;
  let aborted = false;
  let benchErrors: Record<string, string> = {};

  const run = async (step: StepId, work: () => Promise<{ status: StepResult["status"]; summary: string; details?: Record<string, unknown> }>): Promise<void> => {
    const t0 = deps.now();
    const done = (status: StepResult["status"], summary: string, details: Record<string, unknown> = {}) => {
      steps.push({ step, status, durationMs: Math.max(0, deps.now() - t0), summary, details });
      if (status === "ok") next.stepSuccess[step] = deps.now();
      if (status === "failed") deps.log("warn", "autopilot step " + step + " failed: " + summary);
    };
    if (opts.signal.aborted || aborted) { aborted = true; return done("skipped", "stopped before this step (run aborted)"); }
    // Between steps the event loop gets a turn, so a long run never starves the server's own requests.
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const r = await withTimeout(work(), deps.timeoutMs?.[step] ?? DEFAULT_TIMEOUTS[step], opts.signal, step);
      done(r.status, r.summary, r.details);
    } catch (e) {
      if (e instanceof Aborted) { aborted = true; return done("skipped", "stopped (run aborted)"); }
      done("failed", (e as Error).message.slice(0, 300));
    }
  };

  // 1. scan apps
  await run("scan", async () => {
    if (cache.scan !== undefined && fresh("scan", SCAN_FRESH_MS)) return { status: "skipped", summary: "scanned " + minutes(startedAt - cache.scan.at) + " min ago, still fresh", details: { apps: scan.apps.length } };
    scan = await deps.scanApps();
    cache.scan = { at: deps.now(), out: scan };
    for (const a of scan.apps) {
      if (!a.installed || next.apps[a.id] !== undefined) continue;
      newSince.apps.push({ id: a.id, name: a.name });
    }
    const cli = scan.apps.filter((a) => a.cli).length;
    const desk = scan.apps.filter((a) => a.desktop).length;
    return { status: "ok", summary: scan.apps.length + " app" + (scan.apps.length === 1 ? "" : "s") + " found (" + cli + " with a command line, " + desk + " with a window)", details: { apps: scan.apps.map((a) => a.id), cli, desktop: desk } };
  });

  // 2. device inventory: per-app models and effort
  await run("inventory", async () => {
    if (cache.inventory !== undefined && fresh("inventory", INVENTORY_FRESH_MS)) return { status: "skipped", summary: "read " + minutes(startedAt - cache.inventory.at) + " min ago, still fresh", details: { apps: inventory.length } };
    inventory = await deps.inventory();
    cache.inventory = { at: deps.now(), out: inventory };
    const models = inventory.reduce((n, a) => n + a.models.length, 0);
    const withEffort = inventory.filter((a) => a.efforts.length > 0 || a.models.some((m) => m.efforts.length > 0)).length;
    return { status: "ok", summary: models + " model" + (models === 1 ? "" : "s") + " in " + inventory.length + " app" + (inventory.length === 1 ? "" : "s") + ", " + withEffort + " with effort options", details: { models, apps: inventory.map((a) => ({ app: a.appId, models: a.models.length, efforts: a.efforts })) } };
  });

  // Which models are new since the last run (needs the inventory, so it sits between steps 2 and 3).
  const keyOf = (appId: string, modelId: string) => appId + "/" + modelId;
  const allModels = inventory.flatMap((a) => a.models.map((m) => ({ key: keyOf(a.appId, m.id), appId: a.appId, modelId: m.id })));
  for (const m of allModels) if (next.models[m.key] === undefined && !deps.benchmarks.hasScore(m.modelId)) newModelsUnmeasured += 1;

  // 3. benchmarks: refresh when older than 24 h, or when a new model has no measurement. Read-only public data; never blocks.
  await run("benchmarks", async () => {
    const last = deps.benchmarks.lastAttemptAt();
    const age = last === null ? Infinity : startedAt - last;
    const stale = age >= BENCHMARK_FRESH_MS;
    const wanted = stale || (newModelsUnmeasured > 0 && age >= BENCHMARK_RETRY_MS);
    if (!wanted) return { status: "skipped", summary: "public benchmarks refreshed " + (last === null ? "never" : minutes(age) + " min ago") + "; no new unmeasured model", details: { newUnmeasured: newModelsUnmeasured } };
    const why = stale ? (last === null ? "no data yet" : "data older than 24 h") : newModelsUnmeasured + " new model(s) without a measurement";
    const r = await deps.benchmarks.refresh(opts.signal);
    benchErrors = r.errors;
    for (const id of r.refreshed) next.sourceFailures[id] = 0;
    for (const id of Object.keys(r.errors)) next.sourceFailures[id] = (next.sourceFailures[id] ?? 0) + 1;
    const failed = Object.keys(r.errors);
    if (failed.length > 0 && r.refreshed.length === 0 && !r.skipped) return { status: "failed", summary: "every public source failed (" + failed.join(", ") + "); the earlier data is kept (" + why + ")", details: { errors: r.errors } };
    return { status: "ok", summary: r.skipped ? "all sources already fresh (" + why + ")" : r.refreshed.length + " source(s) refreshed" + (failed.length > 0 ? ", " + failed.length + " failed (" + failed.join(", ") + ")" : "") + " (" + why + ")", details: { refreshed: r.refreshed, errors: r.errors } };
  });
  for (const [id, n] of Object.entries(next.sourceFailures)) if (n >= FAILING_SOURCE_AFTER) facts.failingSources.push({ id, failures: n, error: benchErrors[id] ?? "" });

  // 4. levels: every model's level through the shared resolver
  await run("levels", async () => {
    const rows: Array<{ key: string; level: string; basis: "measured" | "estimated" | "unmeasured" | "manual"; efforts: string[] }> = [];
    for (const a of inventory) {
      for (const m of a.models) {
        const key = keyOf(a.appId, m.id);
        const l = deps.level(key, m.id);
        const basis = l.basis === "override" ? "manual" : l.basis === "benchmark" ? "measured" : l.unmeasured ? "unmeasured" : "estimated";
        counts.total += 1;
        counts[basis] += 1;
        rows.push({ key, level: l.level, basis, efforts: m.efforts.length > 0 ? m.efforts : a.efforts });
        if (next.models[key] === undefined) newSince.models.push({ key, appId: a.appId, modelId: m.id, level: l.level, basis });
        next.models[key] = { firstSeen: next.models[key]?.firstSeen ?? deps.now(), level: l.level };
      }
    }
    return { status: "ok", summary: counts.total + " model" + (counts.total === 1 ? "" : "s") + ": " + counts.measured + " measured, " + counts.estimated + " estimated, " + counts.unmeasured + " unmeasured" + (counts.manual > 0 ? ", " + counts.manual + " set by you" : "") + (newSince.models.length > 0 ? "; " + newSince.models.length + " new" : ""), details: { models: rows.slice(0, 400), counts } };
  });

  // 5. CLI wiring: only apps that are new, changed, or never tried. Never forced: the connection ladder decides, with its own probes.
  await run("cli-wiring", async () => {
    const connected = new Map(deps.connections.view().map((c) => [c.agentId, c.state]));
    const todo: CliAgentRef[] = scan.agents.filter((a) => {
      const known = state.apps[a.id];
      return known === undefined || known.version !== a.version || !connected.has(a.id);
    });
    for (const a of scan.agents) facts.signInNeeded.push(...((connected.get(a.id) === "not signed in" || connected.get(a.id) === "needs sign-in") ? [{ id: a.id, name: a.name }] : []));
    if (todo.length === 0) return { status: "skipped", summary: scan.agents.length === 0 ? "no command-line agents found" : "no new or changed command-line agent (" + scan.agents.length + " already wired)", details: {} };
    if (deps.dryRun === true) return { status: "skipped", summary: "dry run: would connect " + todo.map((a) => a.name).join(", "), details: { wouldConnect: todo.map((a) => a.id) } };
    const results = await Promise.all(todo.map((a) => deps.connections.connect(a).then(() => ({ id: a.id, ok: true }), (e: unknown) => ({ id: a.id, ok: false, error: (e as Error).message }))));
    const after = new Map(deps.connections.view().map((c) => [c.agentId, c.state]));
    facts.signInNeeded.length = 0;
    for (const a of scan.agents) if (after.get(a.id) === "not signed in" || after.get(a.id) === "needs sign-in") facts.signInNeeded.push({ id: a.id, name: a.name });
    const bad = results.filter((r) => !r.ok);
    return { status: bad.length === results.length ? "failed" : "ok", summary: results.length - bad.length + " of " + results.length + " connected through the usual ladder: " + todo.map((a) => a.name + " " + (after.get(a.id) ?? "?")).join(", "), details: { states: Object.fromEntries(todo.map((a) => [a.id, after.get(a.id) ?? null])) } };
  });
  for (const a of scan.agents) {
    const v = deps.connections.view().find((c) => c.agentId === a.id);
    if ((v?.state === "not signed in" || v?.state === "needs sign-in") && !facts.signInNeeded.some((x) => x.id === a.id)) facts.signInNeeded.push({ id: a.id, name: a.name });
  }

  // 6. desktop wiring: only with the one-time consent, and only for apps whose own switch is on.
  await run("desktop-wiring", async () => {
    if (deps.desktop === null) return { status: "skipped", summary: "desktop driver not available", details: {} };
    const rows = await deps.desktop.list();
    facts.desktopApps = rows.filter((r) => r.installed !== false).length;
    if (!deps.desktopConsent()) return { status: "skipped", summary: facts.desktopApps > 0 ? "desktop consent is off: " + facts.desktopApps + " desktop app(s) left alone" : "desktop consent is off, and no desktop app found", details: { desktopApps: facts.desktopApps } };
    const eligible = rows.filter((r) => r.installed !== false && r.allowed);
    const off = rows.filter((r) => r.installed !== false && !r.allowed).length;
    const todo = eligible.filter((r) => r.running && !r.ready && startedAt - (state.desktopAttempts[r.id] ?? 0) >= DESKTOP_RETRY_MS);
    if (deps.dryRun === true) return { status: "skipped", summary: "dry run: would connect " + (todo.length > 0 ? todo.map((r) => r.name).join(", ") : "nothing") + " (" + eligible.length + " switched on, " + off + " switched off)", details: { wouldConnect: todo.map((r) => r.id) } };
    if (todo.length === 0) return { status: "skipped", summary: eligible.length === 0 ? "consent is on but no desktop app is switched on" + (off > 0 ? " (" + off + " switched off)" : "") : "nothing to connect: " + eligible.filter((r) => r.ready).length + " ready, " + eligible.filter((r) => !r.running && !r.ready).length + " not open", details: {} };
    const out: Array<{ id: string; ok: boolean; reason: string }> = [];
    // One at a time: each connect brings a window to the front.
    for (const r of todo) {
      if (opts.signal.aborted) break;
      next.desktopAttempts[r.id] = deps.now();
      const c = await deps.desktop.connect(r.id, opts.signal).catch((e: unknown) => ({ ok: false, reason: (e as Error).message }));
      out.push({ id: r.id, ok: c.ok, reason: c.reason });
    }
    const ok = out.filter((x) => x.ok).length;
    return { status: ok === 0 && out.length > 0 ? "failed" : "ok", summary: ok + " of " + out.length + " desktop app(s) connected" + (ok < out.length ? " (" + out.filter((x) => !x.ok).map((x) => x.id + ": " + x.reason).join("; ").slice(0, 160) + ")" : ""), details: { results: out } };
  });

  // 7. OpenClaw brain: check and warm; never configures secrets.
  await run("brain", async () => {
    const b = await deps.brain();
    if (!b.enabled) return { status: "skipped", summary: b.note, details: {} };
    return { status: b.healthy === false ? "failed" : "ok", summary: b.note, details: { healthy: b.healthy } };
  });

  // 8. report: persisted state.
  const finishedAt = deps.now();
  const reportBase = { trigger: opts.trigger, startedAt, finishedAt, new: newSince, levels: counts, facts };
  await run("report", async () => {
    const stepNames = steps.filter((s) => s.status === "failed").map((s) => s.step);
    for (const a of scan.apps) if (a.installed) next.apps[a.id] = { firstSeen: next.apps[a.id]?.firstSeen ?? deps.now(), version: scan.agents.find((g) => g.id === a.id)?.version ?? next.apps[a.id]?.version ?? null };
    // A CLI agent that was only connected after this run keeps its version, so it is not tried again until it changes.
    for (const g of scan.agents) next.apps[g.id] = { firstSeen: next.apps[g.id]?.firstSeen ?? deps.now(), version: g.version };
    next.lastRunAt = startedAt;
    return { status: "ok", summary: stepNames.length === 0 ? "report saved" : "report saved; failed: " + stepNames.join(", "), details: {} };
  });
  const finalSteps = steps.slice();
  const report: Report = { ...reportBase, finishedAt: deps.now(), durationMs: Math.max(0, deps.now() - startedAt), steps: finalSteps };
  next.lastReport = report;
  if (!aborted) {
    try { saveState(deps.stateFile, next); } catch (e) { deps.log("warn", "autopilot state not saved: " + (e as Error).message); }
  }
  return { report, state: aborted ? state : next };
}
