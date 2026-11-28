/**
 * Routing → Autopilot: what UNIVERSAL-HARNESS does by itself to stay wired (find apps and models, refresh public benchmarks, set levels,
 * connect CLI apps, and desktop apps unless you switch desktop control off). Nothing here needs a click; the one switch is "Allow desktop control".
 */
import { useCallback, useEffect, useState } from "react";
import type { AutopilotReportView, AutopilotStepView, AutopilotView } from "../../lib/routing-types";
import { api, type AutoConnectView } from "../../lib/api";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BUTTON } from "./shared";

const STEP_LABEL: Record<AutopilotStepView["step"], string> = {
  scan: "Find apps", inventory: "Read models and effort", benchmarks: "Public benchmarks", levels: "Set levels", "cli-wiring": "Connect command-line apps",
  "desktop-wiring": "Connect desktop apps", brain: "OpenClaw brain", report: "Save report",
};
const STATUS_TONE = { ok: "ok", skipped: "neutral", failed: "danger" } as const;
const BASIS_LABEL = { measured: "measured", estimated: "estimated", unmeasured: "unmeasured", manual: "set by you" } as const;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const duration = (ms: number) => (ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : ms + " ms");

/** Polls the autopilot while it is on screen (fast while a run goes). */
function useAutopilot(): [AutopilotView | null, (v: AutopilotView) => void, string | null] {
  const [view, setView] = useState<AutopilotView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = view?.running === true;
  const load = useCallback(() => {
    void api.autopilot().then((v) => { setView(v); setError(null); }).catch((e: unknown) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, running ? 1500 : 10_000);
    return () => window.clearInterval(timer);
  }, [load, running]);
  return [view, setView, error];
}

/** One line at the top of the Live tab. */
export function AutopilotLine() {
  const [view] = useAutopilot();
  if (view === null) return <p className="animate-pulse text-[11px] leading-4 text-faint motion-reduce:animate-none" role="status" data-testid="autopilot-line-loading">Checking the autopilot…</p>;
  const failed = view.report?.steps.filter((s) => s.status === "failed").length ?? 0;
  const text = view.running
    ? "Autopilot is checking this computer now."
    : view.report === null
      ? view.scheduled ? "Autopilot has not run yet; its first check is coming." : "Autopilot has not run yet."
      : "Autopilot checked this computer at " + clock(view.report.finishedAt) + (failed > 0 ? ": " + failed + " step" + (failed === 1 ? "" : "s") + " failed" : ": all good") + (view.waiting.length > 0 ? ", " + view.waiting.length + " waiting for you" : "") + ".";
  return (
    <p className="text-[11px] leading-4 text-muted" data-testid="autopilot-line" role="status">
      {text} <span className="text-faint">Details under Autopilot.</span>
    </p>
  );
}

function StepRow({ s }: { s: AutopilotStepView }) {
  return (
    <li className="flex flex-col gap-0.5 border-t border-line/60 py-0.5 text-[10px]" data-testid="autopilot-step" data-step={s.step} data-status={s.status}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={STATUS_TONE[s.status]}>{s.status}</Badge>
        <span className="text-fg">{STEP_LABEL[s.step]}</span>
        <span className="text-faint">{duration(s.durationMs)}</span>
      </div>
      <div className="break-words text-muted">{s.summary}</div>
    </li>
  );
}

function NewSince({ report }: { report: AutopilotReportView | null }) {
  const n = report?.new;
  const empty = n === undefined || (n.apps.length === 0 && n.models.length === 0);
  return (
    <section className="flex flex-col gap-1" data-testid="autopilot-new">
      <h3 className="text-[12px] text-fg">New since last run</h3>
      {report === null && <div className="text-[11px] text-faint">Nothing yet: the first run has not finished.</div>}
      {report !== null && empty && <div className="text-[11px] text-faint">Nothing new: the same apps and models as the run before.</div>}
      {n !== undefined && n.firstRun && !empty && <div className="text-[10px] text-faint">First run: everything found counts as new.</div>}
      {n !== undefined && n.apps.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted" data-testid="autopilot-new-apps">
          Apps:
          {n.apps.map((a) => <Badge key={a.id}>{a.name}</Badge>)}
        </div>
      )}
      {n !== undefined && n.models.length > 0 && (
        <ul className="flex flex-col" data-testid="autopilot-new-models">
          {n.models.slice(0, 40).map((m) => (
            <li key={m.key} className="flex flex-wrap items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]" data-testid="autopilot-new-model">
              <span className="min-w-0 break-all font-mono text-fg">{m.key}</span>
              <Badge tone={m.basis === "measured" ? "ok" : "neutral"}>{m.level.toUpperCase()}</Badge>
              <span className="text-faint">{BASIS_LABEL[m.basis]}</span>
            </li>
          ))}
          {n.models.length > 40 && <li className="text-[10px] text-faint">and {n.models.length - 40} more</li>}
        </ul>
      )}
    </section>
  );
}

/** "Connect apps automatically": kept on the server; read at once by the connection permission and the desktop apps. */
function AutoConnectSwitch() {
  const toastNow = useApp((s) => s.toastNow);
  const [state, setState] = useState<AutoConnectView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(() => {
    setFailure(null);
    void api.autoConnect().then(setState).catch((e: unknown) => setFailure(errorText(e)));
  }, []);
  useEffect(load, [load]);
  if (state === null) return <Skeleton label="Reading the automatic connections setting…" rows={1} testId="auto-connect-skeleton" error={failure} onRetry={load} />;
  const set = (on: boolean) => {
    const before = state;
    setSaving(true);
    // The switch moves at once; a failed save puts it back.
    setState({ ...state, autoConnect: on });
    void api.setAutoConnect(on).then(setState).catch((e: unknown) => {
      setState(before);
      toastNow(errorText(e), "error");
    }).finally(() => setSaving(false));
  };
  return (
    <section className="flex flex-col gap-1" data-testid="auto-connect">
      <label className="flex items-start gap-1.5 text-[11px] text-fg">
        <input type="checkbox" className="mt-0.5" checked={state.autoConnect && !state.envOff} disabled={saving || state.envOff} onChange={(e) => set(e.target.checked)} data-testid="auto-connect-toggle" />
        <span>
          Connect apps automatically
          <span className="block text-[10px] leading-4 text-muted">On by default. UNIVERSAL-HARNESS connects your coding agents by itself (one small test prompt each, on that agent's own quota), adds itself to apps that work over MCP, and opens an installed desktop app when a prompt needs it. Off: only agents you allow with Test connection get a prompt, and no app is opened for you.</span>
          {state.envOff && <span className="block text-[10px] leading-4 text-warn" data-testid="auto-connect-env">Off for this run: UNIVERSAL-HARNESS was started with HARNESS_AUTO_CONNECT=0.</span>}
        </span>
      </label>
    </section>
  );
}

export function AutopilotTab() {
  const toastNow = useApp((s) => s.toastNow);
  const [view, setView, error] = useAutopilot();
  const [busy, setBusy] = useState<"run" | "consent" | null>(null);

  if (view === null) return <Skeleton label="Reading the autopilot…" rows={5} testId="autopilot-skeleton" error={error !== null ? "Autopilot is not reachable: " + error : null} />;
  const report = view.report;
  const runNow = () => {
    setBusy("run");
    void api.runAutopilot().then(setView).catch((e: unknown) => toastNow(errorText(e), "error")).finally(() => setBusy(null));
  };
  const setConsent = (on: boolean) => {
    setBusy("consent");
    // The switch moves at once; the server's answer is what stays, and a failed save puts it back.
    const before = view;
    setView({ ...view, desktopConsent: on });
    void api.setAutopilotConsent(on).then(setView).catch((e: unknown) => {
      setView(before);
      toastNow(errorText(e), "error");
    }).finally(() => setBusy(null));
  };
  const setRestart = (on: boolean) => {
    setBusy("consent");
    const before = view;
    setView({ ...view, desktopRestart: on });
    void api.setAutopilotRestart(on).then(setView).catch((e: unknown) => {
      setView(before);
      toastNow(errorText(e), "error");
    }).finally(() => setBusy(null));
  };
  const lv = report?.levels;

  return (
    <div className="flex flex-col gap-3" data-testid="autopilot-tab">
      <p className="text-[11px] leading-4 text-muted">
        UNIVERSAL-HARNESS looks after itself: every 15 minutes it finds the AI apps on this computer, reads their models, refreshes public benchmarks, sets
        each model's level and connects what it can. It never sends your prompts anywhere and never spends paid quota.
      </p>

      <AutoConnectSwitch />

      <section className="flex flex-col gap-1" data-testid="autopilot-consent">
        <label className="flex items-start gap-1.5 text-[11px] text-fg">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={view.desktopConsent}
            disabled={busy === "consent"}
            onChange={(e) => setConsent(e.target.checked)}
            data-testid="autopilot-consent-toggle"
          />
          <span>
            Allow desktop control
            <span className="block text-[10px] leading-4 text-muted">On by default, nothing asks you. UNIVERSAL-HARNESS may drive my desktop apps (Electron DevTools, else UI Automation) and type a short test message into them. Never a terminal, a browser or the app that runs UNIVERSAL-HARNESS. Turn it off and it stays off.</span>
          </span>
        </label>
        <label className="flex items-start gap-1.5 text-[11px] text-fg">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={view.desktopRestart === true}
            disabled={busy === "consent" || !view.desktopConsent}
            onChange={(e) => setRestart(e.target.checked)}
            data-testid="autopilot-restart-toggle"
          />
          <span>
            Restart apps to connect them
            <span className="block text-[10px] leading-4 text-muted">Off by default. A running app that cannot be driven is asked to close (ended if it stays) and started again with a developer port open on this computer only. Unsaved work in that app may be lost.</span>
          </span>
        </label>
      </section>

      <section className="flex flex-col gap-1.5" data-testid="autopilot-status">
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className={BUTTON} disabled={view.running || busy === "run"} onClick={runNow} data-testid="autopilot-run">
            {view.running ? "Running…" : "Run now"}
          </button>
          <span className="text-[10px] text-muted" data-testid="autopilot-times">
            {view.running ? "Running now." : report === null ? "No run yet." : "Last run " + clock(report.finishedAt) + " (" + duration(report.durationMs) + ", " + report.trigger + ")."}{" "}
            {view.nextRunAt !== null && !view.running ? "Next run about " + clock(view.nextRunAt) + "." : view.scheduled || view.running ? "" : "No automatic runs on this server."}
          </span>
        </div>
        {lv !== undefined && lv.total > 0 && (
          <div className="text-[10px] text-muted" data-testid="autopilot-levels">
            {lv.total} model{lv.total === 1 ? "" : "s"}: {lv.measured} measured by benchmarks, {lv.estimated} estimated from the name, {lv.unmeasured} unmeasured{lv.manual > 0 ? ", " + lv.manual + " set by you" : ""}.
          </div>
        )}
        {report === null ? (
          <div className="text-[11px] text-faint" data-testid="autopilot-empty">No run has finished yet. The first one starts shortly after UNIVERSAL-HARNESS starts, or press Run now.</div>
        ) : (
          <ol className="flex flex-col" data-testid="autopilot-steps">
            {report.steps.map((s) => <StepRow key={s.step} s={s} />)}
          </ol>
        )}
      </section>

      <NewSince report={report} />

      <section className="flex flex-col gap-1" data-testid="autopilot-waiting">
        <h3 className="text-[12px] text-fg">Waiting for you</h3>
        {report === null && <div className="text-[11px] text-faint">Nothing is known yet.</div>}
        {report !== null && view.waiting.length === 0 && <div className="text-[11px] text-faint">Nothing is waiting for you.</div>}
        {view.waiting.map((w, i) => (
          <div key={w.kind + (w.appId ?? "") + i} className="flex items-start gap-1.5 text-[11px] text-muted" data-testid="autopilot-waiting-item" data-kind={w.kind}>
            <Badge tone="warn">{w.kind === "sign-in" ? "sign in" : w.kind === "payment" ? "payment" : w.kind === "desktop-consent" ? "consent" : "source"}</Badge>
            <span className="min-w-0 break-words">{w.text}</span>
          </div>
        ))}
      </section>
    </div>
  );
}
