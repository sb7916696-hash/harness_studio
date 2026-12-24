/**
 * Routing → Inventory: what the routing brain can choose from (each app with its state, connection, level and window), and what
 * each installed app supports (providers, models, effort levels), read from the apps themselves and never by a paid call.
 */
import { useCallback, useEffect, useState } from "react";
import type { AppProfileView, InventoryReportView, RouterCandidateView } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BUTTON } from "./shared";

const STATE_TONE: Record<string, "ok" | "accent" | "warn" | "neutral" | "danger"> = {
  connected: "ok",
  quota_exhausted: "warn",
  rate_limited: "warn",
  busy: "warn",
  billing_required: "warn",
  needs_login: "warn",
  not_installed: "neutral",
  no_way_in: "danger",
  no_models: "neutral",
};
const LEVEL_TONE: Record<string, "ok" | "accent" | "warn" | "neutral" | "danger"> = { low: "neutral", medium: "ok", high: "accent", max: "warn", extra: "danger" };

export function InventoryTab() {
  const toastNow = useApp((s) => s.toastNow);
  const [candidates, setCandidates] = useState<RouterCandidateView[] | null>(null);
  const [report, setReport] = useState<InventoryReportView | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void api.inventoryCandidates().then((r) => setCandidates(r.candidates)).catch((e: unknown) => toastNow(errorText(e), "error"));
    void api.inventory().then(setReport).catch((e: unknown) => toastNow(errorText(e), "error"));
  }, [toastNow]);
  useEffect(() => {
    load();
    const timer = window.setInterval(() => void api.inventoryCandidates().then((r) => setCandidates(r.candidates)).catch(() => undefined), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const refresh = () => {
    setBusy(true);
    void api.refreshInventory().then(setReport).then(() => api.inventoryCandidates()).then((r) => setCandidates(r.candidates)).catch((e: unknown) => toastNow(errorText(e), "error")).finally(() => setBusy(false));
  };

  if (candidates === null && report === null) return <Skeleton label="Reading this computer…" rows={6} testId="inventory-skeleton" />;
  return (
    <div className="flex flex-col gap-3" data-testid="routing-inventory">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-[11px] leading-4 text-muted">
          The apps the routing brain can send work to, with the live state the router sees. Levels run LOW, MEDIUM, HIGH, MAX, EXTRA;
          a level marked "est." comes from catalog data and has not been measured. The brain itself only sees three coarse tiers.
        </p>
        <button type="button" className={BUTTON} disabled={busy} onClick={refresh} data-testid="inventory-refresh">{busy ? "Reading…" : "Rescan"}</button>
      </div>

      <section className="flex flex-col gap-1" data-testid="inventory-candidates">
        <h3 className="text-[12px] text-fg">Choices for the router</h3>
        {candidates === null && <Skeleton label="Reading the router's choices…" testId="inventory-candidates-skeleton" />}
        {candidates?.length === 0 && <div className="text-[11px] text-faint">No AI app found yet.</div>}
        {(candidates ?? []).map((c) => (
          <div key={c.app + c.source} className="flex flex-wrap items-center gap-1.5 border-t border-line/60 py-0.5 text-[11px]" data-testid="inventory-candidate" data-state={c.state} data-routable={c.routable}>
            <span className="w-32 shrink-0 truncate text-fg" title={c.app}>{c.appName}</span>
            <Badge tone={STATE_TONE[c.state] ?? "neutral"}>{c.state.replace(/_/g, " ")}</Badge>
            {c.via !== null && <span className="font-mono text-[10px] text-faint">{c.via}</span>}
            {c.level !== undefined && c.level !== null && (
              <Badge tone={LEVEL_TONE[c.level] ?? "neutral"}>{c.level.toUpperCase()}{c.levelBasis === "estimate" ? " est." : ""}</Badge>
            )}
            {c.win !== undefined && <Badge tone={c.win === 0 ? "warn" : "accent"}>{c.win === 0 ? "window used up" : c.win + " min left"}</Badge>}
            {c.local === true && <Badge tone="neutral">local</Badge>}
            {c.paid === true && <Badge tone="warn">paid</Badge>}
            {c.source !== "app" && <Badge tone="neutral">{c.source === "openclaw-gateway" ? "via OpenClaw" : "local runtime"}</Badge>}
            <span className="text-[10px] text-faint">{c.usableModels > 0 ? c.usableModels + " model" + (c.usableModels === 1 ? "" : "s") + " the router can use" : c.modelCount > 0 ? c.modelCount + " model" + (c.modelCount === 1 ? "" : "s") + " listed, none usable now" : "no models listed"}{c.effortLevels.length > 0 ? " · effort " + c.effortLevels.join(", ") : ""}</span>
            {!c.routable && <span className="ml-auto text-[10px] text-faint">not routable now</span>}
            {c.restReason !== undefined && <span className="w-full pl-32 text-[10px] text-warn">{c.restReason}</span>}
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-1.5" data-testid="inventory-apps">
        <h3 className="text-[12px] text-fg">What each app supports</h3>
        {report === null && <Skeleton label="Asking each app what it supports…" rows={4} testId="inventory-apps-skeleton" />}
        {report !== null && (report.apps ?? []).length === 0 && <div className="text-[11px] text-faint">No installed app profiled yet.</div>}
        {(report?.apps ?? []).map((a) => <AppCard key={a.appId} app={a} />)}
      </section>

      {report?.openclaw !== undefined && (
        <section className="flex flex-col gap-1" data-testid="inventory-gateway">
          <h3 className="text-[12px] text-fg">OpenClaw Gateway</h3>
          <div className="flex items-center gap-1.5 text-[11px]">
            <Badge tone={report.openclaw.reachable ? "ok" : "danger"}>{report.openclaw.reachable ? "reachable" : "not reachable"}</Badge>
            <span className="text-faint">{report.openclaw.targets.length} agent target{report.openclaw.targets.length === 1 ? "" : "s"}{report.openclaw.targets.length > 0 ? ": " + report.openclaw.targets.map((t) => t.id).join(", ") : ""}</span>
          </div>
          {report.openclaw.error !== undefined && <div className="text-[10px] text-warn">{report.openclaw.error}</div>}
        </section>
      )}
      {report !== null && report.warnings.length > 0 && (
        <details className="text-[10px] text-faint">
          <summary className="cursor-pointer">{report.warnings.length} note{report.warnings.length === 1 ? "" : "s"} from the scan</summary>
          {report.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </details>
      )}
    </div>
  );
}

function AppCard({ app }: { app: AppProfileView }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-sm border border-line px-1.5 py-1" data-testid={"inventory-app-" + app.appId} data-installed={app.installed}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12px] text-fg">{app.appName}</span>
        {app.version !== null && <span className="font-mono text-[10px] text-faint">{app.version}</span>}
        <Badge tone={app.installed ? "ok" : "neutral"}>{app.installed ? "installed" : "config only"}</Badge>
        <span className="text-[10px] text-faint">{app.modelCount === 0 ? "it does not list its models" : app.modelCount + " model" + (app.modelCount === 1 ? "" : "s")}{app.providers.length > 0 ? " · " + app.providers.length + " provider" + (app.providers.length === 1 ? "" : "s") : ""}</span>
        <button type="button" className={BUTTON + " ml-auto"} onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Less" : "Details"}</button>
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted">
        {app.effortLevels.length > 0 ? (
          <>
            <span>effort: {app.effortLevels.join(" · ")}</span>
            {app.effortSource === "documented" && <Badge tone="warn">documented, not verified on this install</Badge>}
            {app.effortSource !== null && app.effortSource !== "documented" && <span className="text-faint">from {app.effortSource.replace("-", " ")}</span>}
          </>
        ) : (
          <span className="text-faint">no effort levels reported</span>
        )}
        {app.defaultModel !== null && <span className="font-mono text-faint">default {app.defaultModel}{app.defaultEffort !== null ? " · " + app.defaultEffort : ""}</span>}
      </div>
      {open && (
        <div className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1">
          {app.path !== null && <div className="break-all font-mono text-[10px] text-faint">{app.path}</div>}
          {app.providers.length > 0 && <div className="text-[10px] text-muted">providers: {app.providers.join(", ")}</div>}
          {app.models.slice(0, 40).map((m) => (
            <div key={m.id} className="flex items-center gap-1.5 font-mono text-[10px]">
              <span className="min-w-0 flex-1 truncate text-fg" title={m.id}>{m.id}</span>
              {m.efforts !== undefined && m.efforts.length > 0 && <span className="text-faint">{m.efforts.join("/")}</span>}
              {m.contextWindow !== null && m.contextWindow !== undefined && <span className="text-faint">{Math.round(m.contextWindow / 1000)}k</span>}
              <span className="text-faint">{m.source}</span>
            </div>
          ))}
          {app.modelCount > Math.min(app.models.length, 40) && <div className="text-[10px] text-faint">…and {app.modelCount - Math.min(app.models.length, 40)} more</div>}
          {app.warnings.map((w, i) => <div key={i} className="text-[10px] text-warn">{w}</div>)}
          {app.read.length > 0 && <div className="text-[10px] text-faint">read from: {app.read.join(" · ")}</div>}
        </div>
      )}
    </div>
  );
}
