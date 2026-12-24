/**
 * Quota monitor: each app's time window (minutes left or used up), why it is resting and when it comes back, and the spend
 * limits with today's reported tokens. Everything is read from the router's own state via GET /api/performance; nothing is guessed.
 * Used at the top of Routing → Live (fetches by itself) and inside Routing → Performance (given the data).
 */
import { useEffect, useState } from "react";
import type { PerformanceResponse } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { Badge, Skeleton } from "../primitives";

type Quota = PerformanceResponse["quota"];

function clock(at: number): string {
  return new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function inText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return m + " min";
  return Math.floor(m / 60) + " h " + (m % 60) + " min";
}

export function QuotaPanel({ quota }: { quota?: Quota }) {
  const [own, setOwn] = useState<Quota | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (quota !== undefined) return;
    let alive = true;
    const load = () => void api.performance().then((p) => { if (alive) { setOwn(p.quota); setError(null); } }).catch((e: unknown) => { if (alive) setError(String((e as Error).message ?? e)); });
    load();
    const timer = window.setInterval(load, 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [quota]);
  const q = quota ?? own;
  if (q === null) return <Skeleton label="Reading quota and limits…" rows={2} testId="quota-skeleton" error={error === null ? null : "Quota unavailable: " + error} />;
  const now = Date.now();
  const lim = q.limits;
  // An app with neither a daily window nor a rest has nothing to report: said once, not on a line each.
  const worthALine = q.apps.filter((a) => a.window !== null || a.rest !== null);
  const quiet = q.apps.length - worthALine.length;

  return (
    <section className="flex flex-col gap-1" data-testid="quota-panel">
      <h3 className="text-[12px] text-fg">Quota and limits</h3>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-faint" data-testid="quota-limits">
        <span>Paid models: <span className={lim.allowPaid ? "text-warn" : "text-muted"}>{lim.allowPaid ? "allowed" : "off"}</span></span>
        <span>Local only: <span className="text-muted">{lim.localOnly ? "yes" : "no"}</span></span>
        <span>Per task: <span className="text-muted">{lim.maxTokensPerTask === null ? "no limit" : lim.maxTokensPerTask.toLocaleString() + " tokens"}</span></span>
        <span data-testid="quota-today">
          Today: <span className="text-muted">{q.today.tokens.toLocaleString()} reported tokens</span>
          {lim.maxTokensPerDay === null ? " (no daily limit)" : " of " + lim.maxTokensPerDay.toLocaleString()}
          {q.today.unknownCalls > 0 ? ", " + q.today.unknownCalls + " call(s) reported none" : ""}
        </span>
      </div>
      {q.apps.length === 0 && <div className="text-[11px] text-faint">No apps are connected yet. Connect an app in Routing → Apps and its window and rests will show here.</div>}
      {worthALine.map((a) => (
        <div key={a.appId} className="flex flex-wrap items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]" data-testid={"quota-app-" + a.appId}>
          <span className="w-28 shrink-0 truncate text-fg" title={a.name}>{a.name}</span>
          {a.window === null ? (
            <span className="text-faint">no daily window set</span>
          ) : a.window.usedUp ? (
            <>
              <Badge tone="danger">used up</Badge>
              {a.window.reopensAt !== null && <span className="text-muted">renews {clock(a.window.reopensAt)} (in {inText(a.window.reopensAt - now)})</span>}
            </>
          ) : a.window.minutesLeft === null ? (
            <span className="text-faint">window length not known</span>
          ) : (
            <>
              <Badge tone={a.window.phase === "unstarted" ? "neutral" : a.window.minutesLeft <= 10 ? "warn" : "ok"}>{a.window.minutesLeft} min left</Badge>
              <span className="text-faint">
                of {a.window.minutes} min{a.window.phase === "unstarted" ? ", starts at the first prompt" : ""}
                {a.window.reopensAt !== null && a.window.phase !== "unstarted" ? ", renews " + clock(a.window.reopensAt) : ""}
              </span>
            </>
          )}
          {a.rest !== null && (
            <span className="text-warn" data-testid={"quota-rest-" + a.appId}>
              resting: {a.rest.reason} · back {clock(a.rest.until)} (in {inText(a.rest.until - now)})
            </span>
          )}
        </div>
      ))}
      {quiet > 0 && <div className="text-[10px] text-faint" data-testid="quota-quiet">{worthALine.length > 0 ? "The other " : ""}{quiet} app{quiet === 1 ? "" : "s"}: no daily time limit known, not resting.</div>}
      {q.otherRests.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="quota-other-rests">
          <div className="text-[10px] text-muted">Other models resting</div>
          {q.otherRests.map((r) => (
            <div key={r.key} className="flex items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]">
              <span className="w-40 shrink-0 truncate font-mono text-fg" title={r.key}>{r.key}</span>
              <span className="min-w-0 flex-1 truncate text-warn" title={r.reason}>{r.reason}</span>
              <span className="text-faint">back {clock(r.until)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
