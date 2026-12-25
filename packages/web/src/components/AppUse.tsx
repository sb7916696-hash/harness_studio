/**
 * Which AI apps on this computer Harness-Studio may use: one switch per command line and per window. It asks by itself while there are
 * apps nobody has answered for (server: router/app-use.ts); Settings > Routing > Apps and the model list lead back to it.
 */
import { useCallback, useEffect, useState } from "react";
import { api, type AppUseRow, type AppUseView } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { Skeleton } from "./primitives";
import { Switch } from "./SetupDialog";

const LOOK_MS = 2500;
const quiet = "h-8 rounded-md border border-line bg-surface-2 px-3 text-[12px] text-fg hover:border-line-strong disabled:opacity-40";
const primary = "h-8 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40";
const keyOf = (r: AppUseRow): string => r.kind + "-" + r.id;

/** Reads the list, again every few seconds while the computer is still being searched or `live` is set. */
function useAppUse(active: boolean, live: boolean) {
  const toastNow = useApp((s) => s.toastNow);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const [view, setView] = useState<AppUseView | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.appUse().then(setView).catch(() => undefined), []);
  const again = active && (live || view === null || !view.scanned);
  useEffect(() => {
    if (!active) return;
    void load();
    if (!again) return;
    const timer = window.setInterval(() => void load(), LOOK_MS);
    return () => window.clearInterval(timer);
  }, [active, again, load]);
  const save = async (body: { apps?: Array<{ kind: AppUseRow["kind"]; id: string; on: boolean }>; done?: boolean }): Promise<boolean> => {
    setBusy(true);
    try {
      setView(await api.saveAppUse(body));
      void refreshProviders();
      return true;
    } catch (e) {
      toastNow(errorText(e), "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { view, busy, save };
}

function Rows({ rows, busy, onSet }: { rows: AppUseRow[]; busy: boolean; onSet: (row: AppUseRow, on: boolean) => void }) {
  return (
    <ul className="flex flex-col">
      {rows.map((r) => (
        <li key={keyOf(r)} className="flex items-start gap-3 border-b border-line/60 py-2.5 last:border-b-0" data-testid={"app-use-" + keyOf(r)} data-on={r.on ? "yes" : "no"}>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] text-fg">
              {r.name} <span className="text-[11px] text-faint">{r.kind === "cli" ? "command line" : "desktop app"}{r.running ? " · open now" : ""}</span>
            </div>
            <div className="mt-0.5 line-clamp-4 break-words text-[11.5px] leading-[17px] text-muted">{r.note}</div>
          </div>
          <Switch on={r.on} disabled={busy} label={"Use " + r.name + (r.kind === "cli" ? " (command line)" : " (desktop app)")} onChange={(on) => onSet(r, on)} testId={"app-use-switch-" + keyOf(r)} />
        </li>
      ))}
    </ul>
  );
}

/** Settings > Routing > Apps. */
export function AppUsePanel() {
  const { view, busy, save } = useAppUse(true, true);
  return (
    <section className="flex flex-col gap-1" data-testid="app-use-panel">
      <h3 className="text-[12px] text-fg">Apps the harness may use</h3>
      <p className="text-[11px] leading-4 text-muted">On: the Universal Router may send your prompts there, on your own account. Off: it never does.</p>
      {view === null ? <Skeleton label="Reading the apps…" rows={3} testId="app-use-skeleton" /> : view.apps.length === 0 ? (
        <div className="text-[11px] text-faint">{view.scanned ? "No AI apps were found on this computer." : "This computer has not been searched yet."}</div>
      ) : <Rows rows={view.apps} busy={busy} onSet={(r, on) => void save({ apps: [{ kind: r.kind, id: r.id, on }] })} />}
    </section>
  );
}

export function AppUseDialog() {
  const reviewing = useApp((s) => s.appUseOpen);
  const setReviewing = useApp((s) => s.setAppUseOpen);
  const waiting = useApp((s) => !s.booted || s.setupOpen !== null || s.trustDialogOpen || s.workspace?.askContext === true);
  const { view, busy, save } = useAppUse(!waiting, reviewing);
  // The apps it asked about stay in the list while the user answers, though each answer settles one of them.
  const [asked, setAsked] = useState<string[] | null>(null);
  const ask = !waiting && view?.ask === true;
  useEffect(() => {
    if (ask && !reviewing) setAsked((now) => now ?? (view?.apps.filter((r) => !r.decided).map(keyOf) ?? null));
  }, [ask, reviewing, view]);

  // Escape closes the list the user opened, wherever the focus is; a question that came by itself is answered with Done.
  useEffect(() => {
    if (!reviewing) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setAsked(null);
      setReviewing(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reviewing, setReviewing]);

  if (waiting || view === null || (!reviewing && asked === null)) return null;
  const rows = reviewing ? view.apps : view.apps.filter((r) => asked!.includes(keyOf(r)));
  const close = (): void => {
    void save({ done: true }).then((ok) => {
      if (!ok) return;
      setAsked(null);
      setReviewing(false);
    });
  };
  return (
    <div
      className="hs-fade fixed inset-0 z-[60] flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="app-use-title"
      data-testid="app-use-dialog"
    >
      <div className="hs-scale-in flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-xl border border-line-strong bg-surface shadow-2xl">
        <div className="px-5 pt-5">
          <h2 id="app-use-title" className="text-[16px] font-semibold text-fg">Which apps may the harness use?</h2>
          <p className="mt-1 text-[12.5px] leading-5 text-muted">
            These AI apps are on this computer. Switch on the ones the Universal Router may send your prompts to; it uses your own account there, and sends one short test
            prompt first. An app that is off is never used. You can change this at any time in Settings &gt; Routing &gt; Apps.
          </p>
        </div>
        <div className="hs-scroll mt-3 min-h-0 flex-1 overflow-y-auto border-y border-line px-5">
          {rows.length === 0 ? <div className="py-4 text-[12px] text-faint">{view.scanned ? "No AI apps were found on this computer." : "Looking for AI apps…"}</div>
            : <Rows rows={rows} busy={busy} onSet={(r, on) => void save({ apps: [{ kind: r.kind, id: r.id, on }] })} />}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4">
          <button type="button" className={quiet} disabled={busy || rows.every((r) => r.on)} onClick={() => void save({ apps: rows.filter((r) => !r.on).map((r) => ({ kind: r.kind, id: r.id, on: true })) })} data-testid="app-use-all">
            Switch all on
          </button>
          <button type="button" className={primary} disabled={busy} autoFocus onClick={close} data-testid="app-use-done">Done</button>
        </div>
      </div>
    </div>
  );
}
