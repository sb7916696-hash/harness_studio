/**
 * Settings → Universal Router: the router (how hard each prompt was and where it went, what is
 * resting after a limit), the CLI agents on this computer, and their models.
 */
import { useCallback, useEffect, useState } from "react";
import type { CliRouterView, ModelPoolView, RouterView } from "@harness-studio/shared";
import { api } from "../lib/api";
import { askConfirm } from "../lib/confirm";
import { errorText, useApp } from "../store/app";
import { Badge } from "./primitives";

const BUTTON = "h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg disabled:opacity-40";
/** Polls the router while it is on screen; the scan, limits and bridge change from elsewhere. */
export function useRouterView(intervalMs = 2000): [RouterView | null, (view: RouterView) => void, () => Promise<void>] {
  const [view, setView] = useState<RouterView | null>(null);
  const load = useCallback(async () => {
    try {
      setView(await api.router());
    } catch {
      /* the next poll tries again */
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), intervalMs);
    return () => window.clearInterval(timer);
  }, [load, intervalMs]);
  return [view, setView, load];
}

export function RouterSection() {
  const toastNow = useApp((s) => s.toastNow);
  const [view, setView, load] = useRouterView();
  const [, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      const result = await fn();
      if (result !== null && typeof result === "object" && "scan" in result) setView(result as RouterView);
      else await load();
    } catch (error) {
      toastNow(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  if (view === null) return <div className="text-[11px] text-faint">Loading the router…</div>;

  return (
    <div className="flex flex-col gap-3" data-testid="router-section">
      <p className="text-[11px] leading-4 text-muted">
        Pick <span className="text-fg">Universal Router · Auto</span> as the model and every prompt goes to one of the CLI agents on
        this computer. The router rates the prompt easy, medium or hard and sends it to the model that fits best, from its tier,
        benchmark scores and tests. If that model hits a limit or fails, the same task goes to the next one. Agents and their models
        are found and set up by themselves when Harness-Studio starts, and checked again every 15 minutes.
      </p>
      <CliRouterPanel />
      <ScanPanel view={{ ...view, scan: { ...view.scan, apps: view.scan.apps.filter((a) => a.kind === "cli") } }} onChanged={() => void load()} onScan={() => void act(() => api.scanDesktopApps())} onConnectAll={() => undefined} />
      <ModelPoolPanel />
      <BenchmarkPanel onImported={() => void load()} onReset={() => void act(() => api.resetProfiles())} onToast={toastNow} />
    </div>
  );
}

function BenchmarkPanel({ onImported, onReset, onToast }: { onImported: () => void; onReset: () => void; onToast: (text: string, tone: "info" | "error") => void }) {
  return (
    <section className="flex flex-col gap-1" data-testid="router-benchmarks">
      <h3 className="text-[12px] text-fg">Scores</h3>
      <p className="text-[11px] leading-4 text-faint">
        Each score blends your benchmark file (each entry with its source and date) with what Harness-Studio measures here:
        speed in tokens a second, and how often requests go through. Measured numbers count for more as they pile up.
        A model with neither is a neutral 50. Numbers you type on a model win over both.
      </p>
      <div className="flex gap-1">
        <label className={BUTTON + " inline-flex cursor-pointer items-center"}>
          Import benchmarks…
          <input
            type="file"
            accept=".json,application/json"
            className="hidden"
            data-testid="router-import-benchmarks"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file === undefined) return;
              void file.text()
                .then((text) => api.importBenchmarks(JSON.parse(text)))
                .then((res) => {
                  onToast(res.text, "info");
                  onImported();
                })
                .catch((err: unknown) => onToast(errorText(err), "error"));
            }}
          />
        </label>
        <button type="button" className={BUTTON} onClick={onReset}>Forget measured numbers</button>
      </div>
    </section>
  );
}

type ScannedApp = RouterView["scan"]["apps"][number];

const STATUS_TONE: Record<ScannedApp["status"], "ok" | "accent" | "warn" | "neutral" | "danger"> = {
  connected: "ok",
  "ready (desktop)": "accent",
  ready: "accent",
  "needs attention": "warn",
  "not connectable": "neutral",
  candidate: "neutral",
};
const WAY_TONE: Record<string, string> = { ok: "text-ok", failed: "text-danger", "not tried": "text-muted", "not available": "text-faint" };

function ScanPanel({ view, onScan, onConnectAll, onChanged }: { view: RouterView; onScan: () => void; onConnectAll: () => void; onChanged: () => void }) {
  const { scan } = view;
  const toastNow = useApp((s) => s.toastNow);
  const [addPath, setAddPath] = useState("");
  const percent = scan.total === 0 ? 0 : Math.round((scan.done / scan.total) * 100);
  const counts = scan.apps.reduce<Record<string, number>>((acc, app) => ({ ...acc, [app.status]: (acc[app.status] ?? 0) + 1 }), {});
  const test = (id: string) => void api.testScannedApp(id).then(onChanged).catch((e: unknown) => toastNow(errorText(e), "error"));
  const add = () => {
    if (addPath.trim() === "") return;
    void api.addScanPath(addPath.trim()).then(() => { setAddPath(""); onChanged(); }).catch((e: unknown) => toastNow(errorText(e), "error"));
  };
  return (
    <section className="flex flex-col gap-1" data-testid="router-scan">
      <div className="flex items-center gap-2">
        <h3 className="text-[12px] text-fg">AI apps and coding agents on this computer</h3>
        <button type="button" className={BUTTON + " ml-auto"} onClick={onScan} disabled={scan.running} data-testid="router-scan-button">
          {scan.running ? "Scanning…" : "Scan system"}
        </button>
      </div>
      {(scan.running || scan.finishedAt !== null) && (
        <div className="flex items-center gap-2">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface-3">
            <div className="h-full bg-accent transition-all" style={{ width: (scan.running ? percent : 100) + "%" }} />
          </div>
          <span className="text-[10px] text-faint">{scan.step}</span>
        </div>
      )}
      {scan.apps.length > 0 && (
        <div className="text-[10px] text-faint" data-testid="router-scan-summary">
          {scan.apps.length} found · {Object.entries(counts).map(([k, n]) => n + " " + k).join(" · ")} · registry knows {scan.registrySize} apps
        </div>
      )}
      {scan.finishedAt !== null && scan.apps.length === 0 && <div className="text-[11px] text-faint">None found.</div>}
      {scan.apps.map((app) => (
        <ScannedAppCard key={app.id} app={app} onTest={() => test(app.id)} />
      ))}
      <div className="mt-1 flex items-center gap-1.5">
        <input
          value={addPath}
          onChange={(e) => setAddPath(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }}
          placeholder="Add app by path: a program or its folder"
          className="h-6 min-w-0 flex-1 rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
          data-testid="router-scan-add-path"
        />
        <button type="button" className={BUTTON} onClick={add} data-testid="router-scan-add">Add</button>
      </div>
      {scan.mcpApps.some((m) => m.present) && (
        <div className="mt-1 flex items-center gap-1.5">
          <span className="text-[11px] text-muted">Apps that can call Harness-Studio over MCP</span>
          <button type="button" className={BUTTON + " ml-auto"} onClick={onConnectAll} data-testid="router-connect-all">Connect all</button>
        </div>
      )}
      {scan.mcpApps.filter((m) => m.present).map((m) => (
        <div key={m.id} className="flex items-center gap-1.5 px-1.5 text-[11px]" data-testid={"router-mcp-" + m.id}>
          <span className="text-fg">{m.name}</span>
          <Badge tone={m.connected ? "ok" : "neutral"}>{m.connected ? "Harness-Studio added" : "not added"}</Badge>
          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-faint" title={m.file}>{m.file}</span>
        </div>
      ))}
    </section>
  );
}

function ScannedAppCard({ app, onTest }: { app: ScannedApp; onTest: () => void }) {
  const [open, setOpen] = useState(false);
  const testable = app.cli !== undefined || app.transport === "LOCAL-HTTP";
  return (
    <div className="rounded-sm border border-line px-1.5 py-1" data-testid={"router-scanned-" + app.id} data-status={app.status} data-reason={app.reasonCode}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12px] text-fg">{app.name}</span>
        <Badge tone={STATUS_TONE[app.status]}>{app.status}</Badge>
        {app.transport !== null && <Badge tone="neutral">{app.transport}</Badge>}
        <Badge tone="neutral">{app.kind}</Badge>
        {app.running && <Badge tone="ok">running</Badge>}
        {app.bridge && <Badge tone="ok">MCP worker connected</Badge>}
        <span className="ml-auto flex items-center gap-1">
          {testable && (
            <button type="button" className={BUTTON} onClick={onTest} disabled={app.testing} title="Sends a one-line prompt using the app's own login, or pings its local server" data-testid={"router-scanned-test-" + app.id}>
              {app.testing ? "Testing…" : "Test connection"}
            </button>
          )}
          <button type="button" className={BUTTON} onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Less" : "Details"}</button>
        </span>
      </div>
      <div className="mt-0.5 text-[11px] text-muted">
        <span className="font-mono text-[10px] text-faint">{app.reasonCode}</span> {app.humanReason}
      </div>
      {/* Fix hints are not shown: Harness-Studio retries by itself instead of handing the user a to-do.
      {app.fixHint !== "" && <div className="text-[11px] text-warn">Fix: {app.fixHint}</div>} */}
      {app.handshake !== undefined && (
        <div className={"mt-0.5 font-mono text-[10px] " + (app.handshake.ok ? "text-ok" : "text-danger")}>
          {app.handshake.ok ? "answered" : "failed"} in {Math.round(app.handshake.ms / 1000)}s{app.handshake.pid !== null ? " · pid " + app.handshake.pid : ""}{app.handshake.model !== null ? " · " + app.handshake.model : ""} · {new Date(app.handshake.at).toLocaleTimeString()}
        </div>
      )}
      {open && (
        <div className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1">
          <div className="break-all font-mono text-[10px] text-faint">{app.path ?? "(no program file)"}</div>
          {app.ways.map((w) => (
            <div key={w.way} className="font-mono text-[10px]">
              <span className="text-muted">{w.way}</span> <span className={WAY_TONE[w.result]}>{w.result}</span> <span className="text-faint">{w.detail}</span>
            </div>
          ))}
          {app.evidence.map((e, i) => (
            <div key={i} className="break-all font-mono text-[10px] text-faint">found in {e.source}: {e.detail}</div>
          ))}
          {app.handshake !== undefined && app.handshake.excerpt !== "" && <div className="break-all font-mono text-[10px] text-faint">reply: {app.handshake.excerpt}</div>}
        </div>
      )}
    </div>
  );
}

/** What the router did lately, what is on cooldown, and what each level would pick now. */
function CliRouterPanel() {
  const toastNow = useApp((s) => s.toastNow);
  const [state, setState] = useState<CliRouterView | null>(null);
  const [settings, setSettings] = useState<RouterView | null>(null);
  const load = useCallback(() => {
    void api.cliRouter().then(setState).catch(() => undefined);
    void api.router().then(setSettings).catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [load]);
  if (state === null) return null;
  const LEVEL_TONE = { easy: "ok", medium: "accent", hard: "warn" } as const;
  return (
    <section className="flex flex-col gap-1.5" data-testid="router-cli">
      <h3 className="text-[12px] text-fg">Router</h3>
      {state.preparing !== null && (
        <div className="rounded-sm border border-accent/40 px-1.5 py-1 text-[11px] text-accent" data-testid="router-preparing">
          Getting the agents on this device ready: {state.preparing}… Prompts wait for this.
        </div>
      )}
      <div className="grid grid-cols-1 gap-1 md:grid-cols-3">
        {(["easy", "medium", "hard"] as const).map((level) => (
          <div key={level} className="rounded-sm border border-line px-1.5 py-1" data-testid={"router-level-" + level}>
            <Badge tone={LEVEL_TONE[level]}>{level}</Badge>
            {state.preview[level].length === 0 && <div className="mt-0.5 text-[10px] text-faint">no model free</div>}
            {state.preview[level].slice(0, 3).map((c, i) => (
              <div key={c.key} className="mt-0.5 truncate text-[10px] text-muted" title={c.why}>
                {i + 1}. <span className={i === 0 ? "text-fg" : ""}>{c.label}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {settings !== null && (
        <>
          <label className="flex items-center gap-1.5 text-[11px] text-muted" data-testid="router-owned-writes">
            <input
              type="checkbox"
              checked={settings.harnessOwnedWrites}
              onChange={(e) => void api.saveRouter({ harnessOwnedWrites: e.target.checked }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"))}
            />
            Require harness-owned writes: file changes go through Harness-Studio's own checkpointed tools
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-muted" data-testid="router-high-risk-consent">
            <input
              type="checkbox"
              checked={settings.consentHighRiskApproval === true}
              onChange={(e) => void api.saveRouter({ consentHighRiskApproval: e.target.checked }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"))}
            />
            Consent to high-risk approval bypass flags for CLI agents (unattended runs)
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-muted" data-testid="router-desktop-only">
            <input
              type="checkbox"
              checked={settings.desktopOnly === true}
              onChange={(e) => void api.saveRouter({ desktopOnly: e.target.checked }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"))}
            />
            Desktop apps only (test scope): no CLI agent is scanned or started, and no provider model is offered
          </label>
        </>
      )}
      {state.connections.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="router-connections">
          <div className="flex items-center text-[11px] text-muted">
            CLI agents Harness-Studio connected itself (each proved with a real task on this start)
            <button type="button" className={BUTTON + " ml-auto"} onClick={() => void api.retryConnections().then(() => toastNow("Trying every agent again", "info")).catch((e: unknown) => toastNow(errorText(e), "error"))}>Try again</button>
          </div>
          {state.connections.map((c) => (
            <div key={c.agentId} className="flex flex-col gap-0.5 border-t border-line/60 pt-0.5 text-[10px]" data-testid={"router-connection-" + c.agentId}>
              <div className="flex items-center gap-1.5">
                <Badge tone={c.state === "connected" ? "ok" : c.state === "testing" ? "accent" : "warn"}>{c.state}</Badge>
                <span className="text-fg">{c.name}</span>
                {c.transport !== null && <span className="font-mono text-faint">{c.transport}</span>}
                {c.state !== "connected" && c.state !== "testing" && (
                  <button
                    type="button"
                    className={BUTTON}
                    data-testid={"router-test-" + c.agentId}
                    onClick={() => void api.testConnection(c.agentId, false)
                      .then(async (r) => {
                        const ok = await askConfirm({ title: "Start a test run?", message: r.text, confirmLabel: "Run test" });
                        if (!ok) return;
                        await api.testConnection(c.agentId, true);
                        toastNow("Testing " + c.name, "info");
                      })
                      .catch((e: unknown) => toastNow(errorText(e), "error"))}
                  >
                    Test connection
                  </button>
                )}
                <span className={c.handshakeOk ? "text-ok" : "text-faint"}>handshake {c.handshakeOk ? "✓" : "✗"}</span>
                <span className={c.hasUsableQuota ? "text-ok" : "text-faint"}>usable allowance {c.hasUsableQuota ? "✓" : "✗"}</span>
                {c.answeredModel !== null && <span className="truncate font-mono text-faint">answered by {c.answeredModel}</span>}
                {settings !== null && settings.harnessOwnedWrites && c.state === "connected" && (
                  <label className="ml-auto flex items-center gap-1 text-faint">
                    <input
                      type="checkbox"
                      checked={settings.directAccess[c.agentId] === true}
                      onChange={(e) => {
                        const allowed = e.target.checked;
                        if (allowed) {
                          void askConfirm({
                            title: "Allow direct file access?",
                            message:
                              "This agent will edit files itself. Harness-Studio will snapshot first and show you a diff after, but cannot stop it mid-task.",
                            confirmLabel: "Allow",
                          }).then((ok) => {
                            if (ok) {
                              void api.saveRouter({ directAccess: { agentId: c.agentId, allowed } }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"));
                            }
                          });
                          return;
                        }
                        void api.saveRouter({ directAccess: { agentId: c.agentId, allowed } }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"));
                      }}
                    />
                    Allow {c.name} direct file access
                  </label>
                )}
              </div>
              <div className="text-faint">{c.way !== null ? c.way + ". " : ""}{c.note}</div>
              {c.tried.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-faint">{c.tried.length} attempt{c.tried.length === 1 ? "" : "s"}</summary>
                  {c.tried.map((t, i) => (
                    <div key={i} className={"font-mono " + (t.ok ? "text-ok" : "text-warn")}>
                      {t.ok ? "✓" : "✗"} [{t.transport}] {t.command ?? t.way} · {Math.round(t.ms / 1000)}s{t.answeredModel != null ? " · " + t.answeredModel : ""}{t.error !== undefined ? " · " + t.error : ""}
                    </div>
                  ))}
                </details>
              )}
            </div>
          ))}
        </div>
      )}
      {state.cooldowns.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <div className="text-[11px] text-muted">Resting after a limit or failure</div>
          {state.cooldowns.map((c) => (
            <div key={c.key} className="flex items-center gap-1.5 text-[10px]">
              <span className="font-mono text-fg">{c.key}</span>
              <span className="text-faint">{c.state !== undefined ? c.state + " · " : ""}{c.reason} · {c.state === "QUOTA_EXHAUSTED" ? "resets " + new Date(c.until).toLocaleString() : "back at " + new Date(c.until).toLocaleTimeString()}</span>
              <button type="button" className={BUTTON + " ml-auto"} onClick={() => void api.clearCooldown(c.key).then(setState).catch((e: unknown) => toastNow(errorText(e), "error"))}>Try now</button>
            </div>
          ))}
        </div>
      )}
      {state.decisions.length > 0 && (
        <details open className="text-[10px]">
          <summary className="cursor-pointer text-[11px] text-muted">Recent routing ({state.decisions.length})</summary>
          {state.decisions.map((d, i) => (
            <div key={i} className="mt-0.5 border-t border-line/60 pt-0.5" data-testid="router-decision">
              <div className="flex items-center gap-1.5">
                <Badge tone={LEVEL_TONE[d.rating.level]}>{d.rating.level}</Badge>
                <span className="min-w-0 flex-1 truncate text-fg">{d.prompt}</span>
                <span className="text-faint">{new Date(d.at).toLocaleTimeString()}</span>
              </div>
              <div className="text-faint">{d.rating.why.join("; ")}</div>
              {d.tried.map((t, j) => (
                <div key={j} className={"font-mono " + (t.result === "answered" ? "text-ok" : "text-warn")}>
                  {t.result === "answered" ? "✓" : "✗"} {t.key}{t.transport !== null ? " over " + t.transport : ""} · {t.result} · {Math.round(t.ms / 1000)}s{t.result !== "answered" ? " · " + t.detail : ""}
                </div>
              ))}
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

type PoolModelView = ModelPoolView["models"][number];
type PoolAgentView = ModelPoolView["agents"][number];

const MODEL_STATE_TONE: Record<PoolModelView["state"], "ok" | "accent" | "warn" | "neutral" | "danger"> = {
  tested: "ok",
  processing: "accent",
  "priors only": "neutral",
  new: "accent",
  failed: "danger",
  excluded: "neutral",
  "paid (not tested)": "warn",
};

/**
 * Every model the connected agents can run: what is known without a call, which were tested
 * (and what each test cost), daily windows, and the user's OK for paid models.
 */
function ModelPoolPanel() {
  const toastNow = useApp((s) => s.toastNow);
  const [pool, setPool] = useState<ModelPoolView | null>(null);
  const [filter, setFilter] = useState<"usable" | "all" | "tested" | "free" | "paid">("usable");
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});
  const load = useCallback(() => void api.modelPool().then(setPool).catch(() => undefined), []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [load]);
  const act = (work: Promise<unknown>) => void work.then(load).catch((e: unknown) => toastNow(errorText(e), "error"));
  if (pool === null) return null;
  const keep = (m: PoolModelView) =>
    filter === "all" ? true : filter === "tested" ? m.probe !== undefined : filter === "free" ? m.access === "free" : filter === "paid" ? m.access === "paid" : !m.gone && m.state !== "failed" && m.state !== "paid (not tested)";
  return (
    <section className="flex flex-col gap-1" data-testid="router-pool">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[12px] text-fg">Models from your agents</h3>
        <span className="text-[10px] text-faint">listed for free every 15 min; each tested at most once, free and sign-in models first</span>
        <button type="button" className={BUTTON + " ml-auto"} onClick={() => act(api.refreshModelPool())} data-testid="router-pool-refresh">Check for new models</button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
        <label className="flex items-center gap-1">
          Test budget per agent per day
          <input type="number" min={0} max={50} value={pool.budget.probesPerAgentPerDay} onChange={(e) => act(api.setPoolBudget({ probesPerAgentPerDay: Number(e.target.value) }))} className="h-6 w-12 rounded-sm border border-line bg-surface-2 px-1 text-fg" data-testid="router-pool-budget" />
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={pool.budget.autoVerify} onChange={(e) => act(api.setPoolBudget({ autoVerify: e.target.checked }))} data-testid="router-pool-auto" />
          test one model per quota group by itself
        </label>
        <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} className="ml-auto h-6 rounded-sm border border-line bg-surface-2 px-1 text-[11px] text-fg" data-testid="router-pool-filter">
          <option value="usable">usable now</option>
          <option value="tested">tested</option>
          <option value="free">free</option>
          <option value="paid">paid</option>
          <option value="all">all</option>
        </select>
      </div>
      {pool.agents.length === 0 && <div className="text-[11px] text-faint">No agent's models read yet. Press Check for new models.</div>}
      {pool.agents.map((agent) => {
        const models = pool.models.filter((m) => m.agentId === agent.agentId);
        const shown = models.filter(keep);
        const counts = models.reduce<Record<string, number>>((acc, m) => ({ ...acc, [m.state]: (acc[m.state] ?? 0) + 1 }), {});
        const limit = showAll[agent.agentId] === true ? shown.length : 12;
        return (
          <div key={agent.agentId} className="rounded-sm border border-line px-1.5 py-1" data-testid={"router-pool-agent-" + agent.agentId}>
            <PoolAgentHeader agent={agent} total={models.length} counts={counts} act={act} />
            {shown.slice(0, limit).map((m) => (
              <PoolModelRow key={m.key} model={m} running={pool.running.includes(m.key)} onTest={() => act(api.testPoolModel(m.key))} />
            ))}
            {shown.length > limit && (
              <button type="button" className="mt-0.5 text-[10px] text-accent" onClick={() => setShowAll({ ...showAll, [agent.agentId]: true })}>Show {shown.length - limit} more</button>
            )}
          </div>
        );
      })}
      {pool.changes.length > 0 && (
        <details className="text-[10px] text-faint">
          <summary className="cursor-pointer">Changes ({pool.changes.length})</summary>
          {[...pool.changes].reverse().map((c, i) => (
            <div key={i}>{new Date(c.at).toLocaleString()} · {c.text}</div>
          ))}
        </details>
      )}
    </section>
  );
}

function PoolAgentHeader({ agent, total, counts, act }: { agent: PoolAgentView; total: number; counts: Record<string, number>; act: (w: Promise<unknown>) => void }) {
  const [minutes, setMinutes] = useState(String(agent.window?.minutes ?? 0));
  const paid = agent.paid;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12px] text-fg">{agent.name}</span>
        <span className="font-mono text-[10px] text-faint">{agent.version}</span>
        <Badge tone="neutral">{agent.listing === "listed" ? total + " models" : "uses its own setting"}</Badge>
        <Badge tone={paid === "working" ? "ok" : paid === "listed, not tested" ? "warn" : "neutral"}>{paid === "none listed" ? "free / sign-in only" : paid === "working" ? (agent.allowPaid ? "paid in use" : "paid works, not allowed") : paid === "not working" ? "paid not working" : "paid listed, unused"}</Badge>
        {agent.minutesLeft !== null && <Badge tone={agent.minutesLeft === 0 ? "warn" : "accent"}>{agent.minutesLeft === 0 ? "daily window used up" : agent.window?.startedAt === null ? agent.minutesLeft + " min today, used first" : agent.minutesLeft + " min left, used first"}</Badge>}
        <span className="ml-auto text-[10px] text-faint">tests today {agent.spent.probes} · {agent.spent.tokens.toLocaleString("en-US")} tokens</span>
      </div>
      <div className="text-[10px] text-faint">{Object.entries(counts).map(([k, n]) => n + " " + k).join(" · ")}</div>
      {agent.listError !== null && <div className="text-[10px] text-danger">Couldn't list models: {agent.listError}</div>}
      <div className="flex flex-wrap items-center gap-1.5">
        {paid !== "none listed" && (
          agent.allowPaid ? (
            <button type="button" className={BUTTON} onClick={() => act(api.allowPaidModels(agent.agentId, false))}>Stop using paid models</button>
          ) : (
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                void askConfirm({
                  title: "Check paid access?",
                  message: "Test one paid model per provider for " + agent.name + ", and use paid models once one works? Each test is a tiny request, but it is billed.",
                  confirmLabel: "Check paid access",
                }).then((ok) => {
                  if (ok) act(api.allowPaidModels(agent.agentId, true));
                });
              }}
              data-testid={"router-pool-paid-" + agent.agentId}
            >
              Check paid access
            </button>
          )
        )}
        <label className="flex items-center gap-1 text-[10px] text-muted">
          daily window (min, 0 = none)
          <input value={minutes} onChange={(e) => setMinutes(e.target.value)} onBlur={() => act(api.setAgentWindow(agent.agentId, Math.max(0, Number(minutes) || 0)))} className="h-5 w-12 rounded-sm border border-line bg-surface-2 px-1 text-fg" data-testid={"router-pool-window-" + agent.agentId} />
        </label>
      </div>
    </div>
  );
}

function PoolModelRow({ model, running, onTest }: { model: PoolModelView; running: boolean; onTest: () => void }) {
  const cost = model.probe?.inputTokens !== null && model.probe?.inputTokens !== undefined ? (model.probe.inputTokens + (model.probe.outputTokens ?? 0)).toLocaleString("en-US") + " tokens" : null;
  return (
    <div className="flex items-start gap-1.5 border-t border-line/60 py-0.5" data-testid={"router-pool-model"} data-state={model.state}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-fg">{model.label}</span>
          <span className="font-mono text-[10px] text-faint">{model.modelId}</span>
          <Badge tone={model.access === "free" ? "ok" : model.access === "paid" ? "warn" : "neutral"}>{model.access === "login" ? "with sign-in" : model.access}</Badge>
          <Badge tone="neutral">{model.tier}</Badge>
          {model.contextWindow !== null && <span className="text-[10px] text-faint">{Math.round(model.contextWindow / 1000)}k ctx</span>}
          {model.tools === true && <span className="text-[10px] text-faint">tools</span>}
          <Badge tone={MODEL_STATE_TONE[model.state]}>{running ? "processing…" : model.state}</Badge>
        </div>
        <div className="text-[10px] text-faint">
          {model.reason}
          {model.probe !== undefined && " · " + Math.round(model.probe.ms / 1000) + "s" + (cost !== null ? " · " + cost : "") + " · " + new Date(model.probe.at).toLocaleString()}
        </div>
      </div>
      {model.state !== "excluded" && (
        <button type="button" className={BUTTON} onClick={onTest} disabled={running} title="One-line prompt; counts against today's test budget">
          Test
        </button>
      )}
    </div>
  );
}

