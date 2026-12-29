/** Routing → Apps and models: what is installed, how each app is reached, and every model the agents can run. */
import { useCallback, useEffect, useState } from "react";
import type { ModelPoolView, RouterView } from "@harness-studio/shared";
import { api } from "../../lib/api";
import { askConfirm } from "../../lib/confirm";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BUTTON } from "./shared";
import { AppUsePanel } from "../AppUse";
import { BlockersPanel } from "./BlockersPanel";
import { DesktopPanel } from "./DesktopPanel";

type ScannedApp = RouterView["scan"]["apps"][number];

/** How it is reached, in words (the short name is in the details). */
const TRANSPORT_TEXT: Record<string, string> = { "CLI-ACP": "command line", "CLI-HEADLESS": "command line", PTY: "hidden terminal", "LOCAL-HTTP": "local server", "MCP-SERVER": "MCP", "MCP-WORKER": "MCP worker", DESKTOP: "its window", ASSISTED: "copy and paste" };

const STATUS_TONE: Record<ScannedApp["status"], "ok" | "accent" | "warn" | "neutral" | "danger"> = {
  connected: "ok",
  ready: "accent",
  "ready (desktop)": "accent",
  "needs attention": "warn",
  "not connectable": "neutral",
  candidate: "neutral",
};
const WAY_TONE: Record<string, string> = { ok: "text-ok", failed: "text-fg", "not tried": "text-muted", "not available": "text-faint" };

export function ScanPanel({ view, onScan, onChanged }: { view: RouterView; onScan: () => void; onChanged: () => void }) {
  const { scan } = view;
  const toastNow = useApp((s) => s.toastNow);
  const [addPath, setAddPath] = useState("");
  const [connecting, setConnecting] = useState(false);
  const connectAll = () => {
    setConnecting(true);
    void api.connectAllMcpApps()
      .then((r) => { toastNow(r.text, "info"); onChanged(); })
      .catch((e: unknown) => toastNow(errorText(e), "error"))
      .finally(() => setConnecting(false));
  };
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
          <button type="button" className={BUTTON + " ml-auto"} onClick={connectAll} disabled={connecting} data-testid="router-connect-all">{connecting ? "Connecting…" : "Connect all"}</button>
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
        {app.transport !== null && <span className="text-[10px] text-faint" title={app.transport}>{TRANSPORT_TEXT[app.transport] ?? app.transport}</span>}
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
        {app.humanReason}
      </div>
      {app.status === "needs attention" && app.fixHint !== "" && !app.humanReason.includes(app.fixHint) && <div className="text-[11px] text-fg" data-testid={"router-scanned-fix-" + app.id}>What to do: {app.fixHint}</div>}
      {app.handshake !== undefined && (
        <div className={"mt-0.5 font-mono text-[10px] " + (app.handshake.ok ? "text-ok" : "text-fg")}>
          {app.handshake.ok ? "answered" : "failed"} in {Math.round(app.handshake.ms / 1000)}s{app.handshake.pid !== null ? " · pid " + app.handshake.pid : ""}{app.handshake.model !== null ? " · " + app.handshake.model : ""} · {new Date(app.handshake.at).toLocaleTimeString()}
        </div>
      )}
      {open && (
        <div className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1">
          <div className="break-all font-mono text-[10px] text-faint">{app.path ?? "(no program file)"} · {app.kind} · {app.reasonCode}</div>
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
export function ModelPoolPanel() {
  const toastNow = useApp((s) => s.toastNow);
  const [pool, setPool] = useState<ModelPoolView | null>(null);
  const [filter, setFilter] = useState<"usable" | "all" | "tested" | "free" | "paid">("usable");
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const load = useCallback(() => void api.modelPool().then((p) => { setPool(p); setFailure(null); }).catch((e: unknown) => setFailure(errorText(e))), []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [load]);
  const act = (work: Promise<unknown>) => void work.then(load).catch((e: unknown) => toastNow(errorText(e), "error"));
  if (pool === null) return <Skeleton label="Reading your agents' models…" rows={6} testId="models-skeleton" error={failure} onRetry={load} />;
  const keep = (m: PoolModelView) =>
    filter === "all" ? true : filter === "tested" ? m.probe !== undefined : filter === "free" ? m.access === "free" : filter === "paid" ? m.access === "paid" : !m.gone && m.state !== "failed" && m.state !== "paid (not tested)";
  return (
    <section className="flex flex-col gap-1" data-testid="router-pool">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[12px] text-fg">Models from your agents</h3>
        <span className="text-[10px] text-faint">listed for free every 15 min; each tested at most once, free and sign-in models first</span>
        <button type="button" className={BUTTON + " ml-auto"} disabled={checking} aria-busy={checking} onClick={() => { setChecking(true); act(api.refreshModelPool().finally(() => setChecking(false))); }} data-testid="router-pool-refresh">{checking ? "Checking…" : "Check for new models"}</button>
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
      {agent.listError !== null && <div className="text-[10px] text-fg">Couldn't list models: {agent.listError}</div>}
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
          <LevelControl modelKey={model.key} modelId={model.modelId} level={(model as { level?: string }).level} basis={(model as { levelBasis?: string }).levelBasis} score={(model as { levelScore?: number }).levelScore} />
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

const LEVEL_IDS = ["low", "medium", "high", "max", "extra"] as const;

/** The five-level class of a model with a manual override ("auto" = derived from benchmark scores or the catalog). */
export function LevelControl({ modelKey, modelId, level, basis, score }: { modelKey: string; modelId: string; level: string | undefined; basis: string | undefined; score?: number | undefined }) {
  const toastNow = useApp((s) => s.toastNow);
  if (level === undefined) return null;
  return (
    <select
      value={basis === "override" ? level : "auto"}
      onChange={(e) => void api.setLevelOverride(modelKey || modelId, e.target.value === "auto" ? null : e.target.value).catch((err: unknown) => toastNow(errorText(err), "error"))}
      title={"Level " + level.toUpperCase() + (basis === "override" ? " (set by you)" : basis === "benchmark" ? " (from benchmark scores" + (score !== undefined ? ": " + score + " of 100" : "") + ")" : " (no benchmark score: estimated from catalog data, not measured)")}
      className="h-5 rounded-sm border border-line bg-surface-2 px-0.5 text-[10px] text-fg"
      data-testid="model-level"
      data-level={level}
      data-basis={basis}
    >
      <option value="auto">{level.toUpperCase()}{basis === "estimate" ? " (no score)" : basis === "benchmark" && score !== undefined ? " · " + score : ""}</option>
      {LEVEL_IDS.map((l) => (
        <option key={l} value={l}>{l.toUpperCase()}{basis === "override" && l === level ? " · set" : ""}</option>
      ))}
    </select>
  );
}

/** The apps tab: AI apps and coding agents found on this computer, and how each is reached. */
export function AppsTab({ view, onScan, onChanged }: { view: RouterView; onScan: () => void; onChanged: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <BlockersPanel />
      <AppUsePanel />
      <ScanPanel view={{ ...view, scan: { ...view.scan, apps: view.scan.apps.filter((a) => a.kind === "cli") } }} onChanged={onChanged} onScan={onScan} />
      <DesktopPanel />
    </div>
  );
}

/** The models tab: every model the connected agents can run. */
export function ModelsTab() {
  return <ModelPoolPanel />;
}
