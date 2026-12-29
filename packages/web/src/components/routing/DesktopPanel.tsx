/** Routing → Apps: chatbots and desktop apps Harness-Studio can chat with through their windows (UI Automation). On by default (switch it off in Routing > Autopilot). */
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { DesktopAppView, DesktopState, DesktopView } from "../../lib/routing-types";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BlockerText } from "./BlockersPanel";
import { BUTTON } from "./shared";

const TONE: Record<DesktopState, "ok" | "accent" | "warn" | "neutral" | "danger"> = {
  unsupported: "neutral",
  "not-installed": "neutral",
  ungranted: "neutral",
  granted: "warn",
  calibrating: "accent",
  ready: "ok",
  running: "accent",
  "not-running": "warn",
  "not-inspectable": "warn",
  failed: "danger",
};
const LABEL: Record<DesktopState, string> = {
  unsupported: "unsupported on this platform",
  "not-installed": "not installed",
  ungranted: "switched off",
  granted: "allowed, not connected",
  calibrating: "connecting…",
  ready: "ready (desktop)",
  running: "working",
  "not-running": "not running",
  "not-inspectable": "not inspectable",
  failed: "failed",
};

export function DesktopPanel() {
  const toastNow = useApp((s) => s.toastNow);
  const [view, setView] = useState<DesktopView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useCallback(() => void api.desktop().then((v) => { setView(v); setFailure(null); }).catch((e: unknown) => setFailure(errorText(e))), []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [load]);
  const act = (work: Promise<DesktopView>) => void work.then(setView).catch((e: unknown) => toastNow(errorText(e), "error"));
  if (view === null) return <Skeleton label="Looking for chatbots and desktop apps…" rows={4} testId="desktop-skeleton" error={failure} onRetry={load} />;
  const unsupported = !view.platform.ok;
  return (
    <section className="flex flex-col gap-1" data-testid="desktop-panel">
      <h3 className="text-[12px] text-fg">Chatbots and desktop apps</h3>
      <p className="text-[11px] leading-4 text-muted" data-testid="desktop-warning">
        Harness-Studio may drive the window of an app you switched on and type into it, only when you press Connect, when a prompt is routed to that app, or when you press Run now in Autopilot. You can switch one app, or all desktop control, off. It never drives
        a terminal, a browser or the app that runs Harness-Studio. Whatever the app writes is treated as untrusted text: Harness-Studio runs only its own commands, through its own permissions.
      </p>
      {unsupported && <div className="text-[11px] text-fg" data-testid="desktop-unsupported">Unsupported on this platform: {view.platform.reason}</div>}
      <label className="flex items-start gap-1.5 text-[11px] text-muted">
        <input type="checkbox" checked={view.consent} disabled={unsupported} onChange={(e) => act(api.setDesktopConsent(e.target.checked))} data-testid="desktop-consent" />
        <span>
          <span className="text-fg">Allow desktop control</span>
          <span className="block text-[10px] text-faint" data-testid="desktop-consent-text">{view.consentText}</span>
        </span>
      </label>
      {view.apps.length === 0 && <div className="text-[11px] text-faint">No desktop apps are known.</div>}
      {view.apps.filter((a) => a.state !== "not-installed").map((app) => (
        <DesktopCard key={app.id} app={app} disabled={unsupported} act={act} />
      ))}
      {view.apps.some((a) => a.state === "not-installed") && <div className="text-[10px] text-faint" data-testid="desktop-not-installed">Also known, not installed here: {view.apps.filter((a) => a.state === "not-installed").map((a) => a.name).join(", ")}</div>}
    </section>
  );
}

function DesktopCard({ app, disabled, act }: { app: DesktopAppView; disabled: boolean; act: (w: Promise<DesktopView>) => void }) {
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const working = app.state === "calibrating" || app.state === "running" || app.busy;
  return (
    <div className="rounded-sm border border-line px-1.5 py-1" data-testid={"desktop-app-" + app.id} data-state={app.state}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12px] text-fg">{app.name}</span>
        <Badge tone={TONE[app.state]}>{LABEL[app.state]}</Badge>
        {app.running && <Badge tone="ok">running</Badge>}
        <label className="ml-auto flex items-center gap-1 text-[11px] text-muted">
          <input type="checkbox" checked={app.allowed} disabled={disabled || app.state === "not-installed"} onChange={(e) => act(api.setDesktopAllowed(app.id, e.target.checked))} data-testid={"desktop-allow-" + app.id} aria-label={"Allow " + app.name} />
          Allow
        </label>
        <button type="button" className={BUTTON} disabled={!app.allowed || working || disabled} onClick={() => act(api.connectDesktop(app.id))} data-testid={"desktop-connect-" + app.id} title="Brings the app to the front and sends one harmless test message">
          {app.state === "calibrating" ? "Connecting…" : "Connect"}
        </button>
        <button type="button" className={BUTTON} disabled={!working} onClick={() => act(api.stopDesktop(app.id))} data-testid={"desktop-stop-" + app.id}>Stop</button>
      </div>
      <div className="mt-0.5 text-[11px] text-muted" data-testid={"desktop-status-" + app.id}>{app.blocker != null ? app.blocker.what : app.statusText}</div>
      {app.blocker != null && <BlockerText blocker={app.blocker} />}
      {app.profile !== null && (
        <div className="mt-0.5 font-mono text-[10px] text-faint" data-testid={"desktop-profile-" + app.id}>
          calibrated {new Date(app.profile.calibratedAt).toLocaleString()} · input {app.profile.input} · sends with {app.profile.send} · inserts by {app.profile.insert} · quiet {app.profile.quietMs} ms{app.profile.appVersion !== null ? " · version " + app.profile.appVersion : ""}
        </div>
      )}
      {app.state === "ready" && (
        <div className="mt-1 flex items-center gap-1.5">
          <button type="button" className={BUTTON} disabled={working || reading} aria-busy={reading} onClick={() => { setReading(true); act(api.desktopModels(app.id).finally(() => setReading(false))); }} data-testid={"desktop-models-read-" + app.id} title="Opens the app's model picker and closes it again; no option is clicked">
            {reading ? "Reading its models…" : app.models === null ? "Read its models" : "Read its models again"}
          </button>
          {app.models !== null && <span className="text-[10px] text-faint">{app.models.models.length} models, read {new Date(app.models.at).toLocaleTimeString()}</span>}
        </div>
      )}
      {reading && <div className="mt-1"><Skeleton label="Opening the app's model list…" rows={2} testId={"desktop-models-skeleton-" + app.id} /></div>}
      {app.models !== null && (
        <ul className="mt-1 flex flex-col gap-0.5" data-testid={"desktop-models-" + app.id}>
          {app.models.models.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center gap-1 text-[11px]" data-testid="desktop-model" data-usable={m.usable ? "yes" : "no"}>
              <span className="min-w-0 break-words text-fg">{m.label}</span>
              {m.selected === true && <Badge tone="accent">selected</Badge>}
              <Badge tone={m.usable ? "ok" : "warn"}>{m.usable ? "usable" : "locked" + (m.lockedReason !== undefined ? ": " + m.lockedReason : "")}</Badge>
              {m.level !== undefined && <Badge tone="neutral">{m.level.toUpperCase()}{m.levelBasis === "estimate" ? " (est.)" : ""}</Badge>}
              {m.effortLevels !== undefined && <span className="text-[10px] text-faint">effort: {m.effortLevels.join(" / ")}</span>}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="mt-0.5 text-[10px] text-accent" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Hide details" : "Details"}</button>
      {open && (
        <div className="mt-0.5 flex flex-col gap-0.5 border-t border-line pt-1">
          <div className="break-all font-mono text-[10px] text-faint">program: {app.exe ?? "(not found: scan the system)"}</div>
          {app.lastConnect !== null &&
            app.lastConnect.stages.map((s, i) => (
              <div key={i} className={"break-words font-mono text-[10px] " + (s.ok ? "text-ok" : "text-fg")}>
                {s.stage}: {s.detail} ({s.ms} ms)
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
