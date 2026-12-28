/**
 * One reconcile run: ordered steps, each failing on its own (a failed step never stops the others). Nothing here
 * drives a desktop app without the user's consent, uses the terminal path, sends a real prompt or spends paid quota.
 */
import { saveState } from "./state.js";
import { APP_REGISTRY } from "../desktop-scan.js";
import {
  BENCHMARK_FRESH_MS, BENCHMARK_RETRY_MS, DEFAULT_TIMEOUTS, DESKTOP_RETRY_MS, FAILING_SOURCE_AFTER, INVENTORY_FRESH_MS, SCAN_FRESH_MS,
  type AutopilotDeps, type AutopilotState, type CliAgentRef, type ConnectionRow, type InventoryApp, type LevelCounts, type NewSince, type Report, type ReportFacts,
  type ScanOutput, type StepId, type StepResult, type StoredRunCache, type Trigger,
} from "./types.js";

/** Results of earlier runs, used when a step is fresh and skipped. Saved with the state, so a restart reuses them too. */
export type RunCache = StoredRunCache;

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

/**
 * needs-login and needs-payment are states of a connection, not failures: they go to the report's waiting lists (with the connector
 * layer's explanation when there is one), and never make a step fail.
 */
export function noteBlocked(facts: ReportFacts, agents: Array<{ id: string; name: string }>, rows: ConnectionRow[]): void {
  for (const a of agents) {
    const v = rows.find((c) => c.agentId === a.id);
    if (v === undefined) continue;
    const blocked = v.blocked ?? (v.state === "not signed in" || v.state === "needs sign-in" ? "needs-login" : null);
    if (blocked === "needs-login" && !facts.signInNeeded.some((x) => x.id === a.id)) facts.signInNeeded.push({ id: a.id, name: a.name });
    if (blocked === "needs-payment") {
      facts.paymentNeeded ??= [];
      if (!facts.paymentNeeded.some((x) => x.id === a.id)) facts.paymentNeeded.push({ id: a.id, name: a.name, note: v.note ?? "" });
    }
    if (v.explain !== undefined && v.explain.length > 0) {
      facts.connectionExplain = (facts.connectionExplain ?? []).filter((x) => x.id !== a.id);
      facts.connectionExplain.push({ id: a.id, name: a.name, state: v.state, explain: v.explain });
    }
  }
}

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

  for (const a of scan.apps) {
    if (a.installed && a.connectability === "UNCONNECTABLE") (facts.unconnectable ??= []).push({ id: a.id, name: a.name, why: a.connectabilityNote ?? "no working control interface" });
  }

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
    const failedBefore = deps.benchmarks.lastAttemptFailed?.() === true;
    const wanted = stale || ((newModelsUnmeasured > 0 || failedBefore) && age >= BENCHMARK_RETRY_MS);
    if (!wanted) return { status: "skipped", summary: "public benchmarks refreshed " + (last === null ? "never" : minutes(age) + " min ago") + "; no new unmeasured model", details: { newUnmeasured: newModelsUnmeasured } };
    const why = stale ? (last === null ? "no data yet" : "data older than 24 h") : failedBefore ? "the last attempt fetched nothing" : newModelsUnmeasured + " new model(s) without a measurement";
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
    noteBlocked(facts, scan.agents, deps.connections.view());
    if (todo.length === 0) return { status: "skipped", summary: scan.agents.length === 0 ? "no command-line agents found" : "no new or changed command-line agent (" + scan.agents.length + " already wired)", details: {} };
    if (deps.dryRun === true) return { status: "skipped", summary: "dry run: would connect " + todo.map((a) => a.name).join(", "), details: { wouldConnect: todo.map((a) => a.id) } };
    const results = await Promise.all(todo.map((a) => deps.connections.connect(a).then(() => ({ id: a.id, ok: true }), (e: unknown) => ({ id: a.id, ok: false, error: (e as Error).message }))));
    const after = new Map(deps.connections.view().map((c) => [c.agentId, c.state]));
    facts.signInNeeded.length = 0;
    facts.paymentNeeded = [];
    noteBlocked(facts, scan.agents, deps.connections.view());
    const bad = results.filter((r) => !r.ok);
    const wiredOk = todo.filter((a) => after.get(a.id) === "connected").length;
    const stillTesting = todo.filter((a) => after.get(a.id) === "testing").length;
    return { status: bad.length === results.length ? "failed" : "ok", summary: (stillTesting > 0 ? "wiring " + results.length + " command-line agent(s), " + stillTesting + " still testing in the background" : wiredOk + " of " + results.length + " connected through the usual ladder") + ": " + todo.map((a) => a.name + " " + (after.get(a.id) ?? "?")).join(", "), details: { states: Object.fromEntries(todo.map((a) => [a.id, after.get(a.id) ?? null])) } };
  });
  noteBlocked(facts, scan.agents, deps.connections.view());

  // 6. desktop wiring: "Allow desktop control" is on by default (owner decision); off by the user means nothing here, and a per-app switch can still exclude one app.
  await run("desktop-wiring", async () => {
    if (deps.desktop === null) return { status: "skipped", summary: "desktop driver not available", details: {} };
    if (deps.desktopOnDemand === true && opts.trigger !== "manual") return { status: "skipped", summary: "desktop apps are connected when a prompt needs one (or by Run now)", details: {} };
    const rows = await deps.desktop.list();
    facts.desktopApps = rows.filter((r) => r.installed !== false).length;
    if (!deps.desktopConsent()) return { status: "skipped", summary: facts.desktopApps > 0 ? "Allow desktop control is switched off (by you): " + facts.desktopApps + " desktop app(s) left alone" : "Allow desktop control is switched off, and no desktop app found", details: { desktopApps: facts.desktopApps } };
    const eligible = rows.filter((r) => r.installed !== false && r.allowed);
    const off = rows.filter((r) => r.installed !== false && !r.allowed).length;
    // Ease ranking (owner decision B): when the same product already has a CONNECTED command-line way (rank above DevTools and UI Automation),
    // its window is not touched at all; the router uses the easier way. A failed or missing CLI falls down to the window.
    const cliState = new Map(deps.connections.view().map((c) => [c.agentId, c.state]));
    const easier = (id: string): string | null => { const cli = APP_REGISTRY.find((x) => x.id === id)?.cli; return cli !== undefined && cliState.get(cli) === "connected" ? cli : null; };
    const skippedEasier = eligible.filter((r) => easier(r.id) !== null).map((r) => r.name + " (via " + easier(r.id) + ")");
    // Run now tries every app that is switched on, also one that is closed (it is opened out of sight) or failed a moment ago.
    const byHand = opts.trigger === "manual";
    const todo = eligible.filter((r) => easier(r.id) === null && !r.ready && (byHand || (r.running && startedAt - (state.desktopAttempts[r.id] ?? 0) >= DESKTOP_RETRY_MS)));
    if (deps.dryRun === true) return { status: "skipped", summary: "dry run: would connect " + (todo.length > 0 ? todo.map((r) => r.name).join(", ") : "nothing") + " (each after a read-only inspection; " + eligible.length + " switched on, " + off + " switched off)", details: { wouldConnect: todo.map((r) => r.id) } };
    if (todo.length === 0) return { status: "skipped", summary: eligible.length === 0 ? "desktop control is on but every desktop app is switched off" + (off > 0 ? " (" + off + " switched off)" : "") : "nothing to connect: " + (skippedEasier.length > 0 ? skippedEasier.length + " reached by an easier way already (" + skippedEasier.join(", ") + "), " : "") + eligible.filter((r) => r.ready).length + " ready, " + eligible.filter((r) => !r.running && !r.ready).length + " not open", details: {} };
    const APP_LIMIT_MS = Math.max(60_000, Math.floor(240_000 / todo.length));
    const out: Array<{ id: string; ok: boolean; reason: string }> = [];
    // One at a time: each connect brings a window to the front.
    for (const r of todo) {
      // The off switch counts at once: it is looked at before each app, not only when the step began.
      if (opts.signal.aborted || !deps.desktopConsent()) break;
      next.desktopAttempts[r.id] = deps.now();
      // A read-only look first (consent already holds): a window that shows no text and no message box is UNCONNECTABLE and nothing is typed into it.
      const seen = await deps.desktop.inspect?.(r.id, opts.signal).catch(() => null);
      if (!deps.desktopConsent()) break;
      if (seen != null && seen.connectability === "UNCONNECTABLE") {
        (facts.unconnectable ??= []).push({ id: r.id, name: r.name, why: seen.reason });
        out.push({ id: r.id, ok: false, reason: "UNCONNECTABLE: " + seen.reason });
        continue;
      }
      if (seen != null && seen.authState === "sign-in-required" && !facts.signInNeeded.some((x) => x.id === r.id)) facts.signInNeeded.push({ id: r.id, name: r.name });
      // One app that never answers must not use up the time of the others.
      const c = await deps.desktop.connect(r.id, AbortSignal.any([opts.signal, AbortSignal.timeout(APP_LIMIT_MS)])).catch((e: unknown) => ({ ok: false, reason: (e as Error).message }));
      out.push({ id: r.id, ok: c.ok, reason: c.reason });
    }
    const ok = out.filter((x) => x.ok).length;
    return { status: ok === 0 && out.length > 0 ? "failed" : "ok", summary: ok + " of " + out.length + " desktop app(s) connected" + (ok < out.length ? " (" + out.filter((x) => !x.ok).map((x) => (rows.find((r) => r.id === x.id)?.name ?? x.id) + ": " + x.reason.slice(0, 200)).join("; ") + ")" : "") + (off > 0 ? "; " + off + " switched off in Routing > Apps" : ""), details: { results: out } };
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
    // Prepare what the router needs next, each part on its own so one failure costs only that part. Nothing here calls an app or a provider.
    const prep: Record<string, unknown> = {};
    const prepNotes: string[] = [];
    const part = async (name: string, work: () => Promise<string | null>) => {
      try { const note = await work(); if (note !== null) prepNotes.push(note); } catch (e) { prep[name + "Error"] = (e as Error).message.slice(0, 200); prepNotes.push(name + " failed"); }
    };
    await part("catalog", async () => {
      if (deps.catalog === undefined) return null;
      const c = await deps.catalog();
      facts.catalog = c.summary;
      for (const a of c.applications) {
        if (a.installed && a.connectability === "UNCONNECTABLE" && a.kind !== "runtime" && !(facts.unconnectable ?? []).some((x) => x.id === a.appId)) (facts.unconnectable ??= []).push({ id: a.appId, name: a.name, why: a.connectabilityNote });
      }
      prep.catalog = c.summary;
      return c.summary.applications + " apps, " + c.summary.providers + " providers, " + c.summary.models + " models (" + c.summary.selectable + " selectable)";
    });
    await part("quota", async () => {
      if (deps.quota === undefined) return null;
      const rest = deps.quota().filter((r) => r.until > deps.now());
      facts.quota = rest.slice(0, 50).map((r) => ({ key: r.key, state: r.state ?? "unavailable", until: r.until, reason: r.reason.slice(0, 160) }));
      return rest.length + " resting by quota or limits";
    });
    await part("candidates", async () => {
      if (deps.candidates === undefined) return null;
      const cs = await deps.candidates();
      facts.candidates = { total: cs.length, routable: cs.filter((c) => c.routable).length, notRoutable: cs.filter((c) => !c.routable).slice(0, 30).map((c) => ({ app: c.app, state: c.state })) };
      return facts.candidates.routable + " of " + cs.length + " routing candidates routable";
    });
    await part("internalBench", async () => {
      if (deps.internalBenchPlan === undefined) return null;
      const plan = await deps.internalBenchPlan(scan.agents.filter((a) => a.ready).map((a) => a.id));
      facts.internalBench = { planned: plan.length, wouldRun: plan.filter((p) => p.decision === "run").length, wouldSkip: plan.filter((p) => p.decision !== "run").length };
      prep.internalBench = plan.slice(0, 30);
      return "internal benchmark planned (not run): " + facts.internalBench.wouldRun + " would run, " + facts.internalBench.wouldSkip + " skipped";
    });
    const stepNames = steps.filter((s) => s.status === "failed").map((s) => s.step);
    for (const a of scan.apps) if (a.installed) next.apps[a.id] = { firstSeen: next.apps[a.id]?.firstSeen ?? deps.now(), version: scan.agents.find((g) => g.id === a.id)?.version ?? next.apps[a.id]?.version ?? null };
    // A CLI agent that was only connected after this run keeps its version, so it is not tried again until it changes.
    for (const g of scan.agents) next.apps[g.id] = { firstSeen: next.apps[g.id]?.firstSeen ?? deps.now(), version: g.version };
    next.lastRunAt = startedAt;
    return { status: "ok", summary: (stepNames.length === 0 ? "report saved" : "report saved; failed: " + stepNames.join(", ")) + (prepNotes.length > 0 ? "; " + prepNotes.join("; ") : ""), details: prep };
  });
  const finalSteps = steps.slice();
  const report: Report = { ...reportBase, finishedAt: deps.now(), durationMs: Math.max(0, deps.now() - startedAt), steps: finalSteps };
  next.lastReport = report;
  // Kept with the state (not only in memory), so the freshness windows still hold after a restart.
  next.cache = { ...(cache.scan !== undefined && !aborted ? { scan: cache.scan } : {}), ...(cache.inventory !== undefined && !aborted ? { inventory: cache.inventory } : {}) };
  if (!aborted) {
    try { saveState(deps.stateFile, next); } catch (e) { deps.log("warn", "autopilot state not saved: " + (e as Error).message); }
  }
  return { report, state: aborted ? state : next };
}
