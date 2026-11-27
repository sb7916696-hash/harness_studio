/**
 * Routing → Performance: how routed work actually went, computed from the outcome ledger (every number is a recorded row).
 * Summary tiles, per-app and per-model tables, two time series (hourly and daily), the routing brain's counters and the quota monitor.
 */
import { useCallback, useEffect, useState } from "react";
import type { PerfBucket, PerfGroup, PerformanceResponse } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { Badge, Skeleton } from "../primitives";
import { QuotaPanel } from "./QuotaPanel";

const pct = (r: number): string => Math.round(r * 100) + "%";
function ms(v: number): string {
  return v >= 10_000 ? Math.round(v / 1000) + " s" : v >= 1000 ? (v / 1000).toFixed(1) + " s" : Math.round(v) + " ms";
}
function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 90) return s + "s ago";
  if (s < 5400) return Math.round(s / 60) + " min ago";
  if (s < 129_600) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86_400) + " d ago";
}
const barTone = (r: number): string => (r >= 0.8 ? "bg-ok" : r >= 0.5 ? "bg-accent" : "bg-danger");

function Tile({ label, value, sub, testId }: { label: string; value: string; sub?: string; testId: string }) {
  return (
    <div className="rounded-sm border border-line px-1.5 py-1" data-testid={testId}>
      <div className="text-[10px] text-faint">{label}</div>
      <div className="font-mono text-[13px] text-fg">{value}</div>
      {sub !== undefined && <div className="text-[10px] text-faint">{sub}</div>}
    </div>
  );
}

function Rate({ g }: { g: PerfGroup }) {
  return (
    <>
      <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-surface-3" title={g.pass + " accepted, " + g.fail + " failed"}>
        <span className={"block h-full " + barTone(g.successRate)} style={{ width: pct(g.successRate) }} />
      </span>
      <span className="w-9 shrink-0 text-right text-muted">{pct(g.successRate)}</span>
    </>
  );
}

function Latency({ g }: { g: PerfGroup }) {
  if (g.latencyMs === null) return <span className="w-full text-right text-faint" title="No row of this group recorded a duration">no timing recorded</span>;
  return (
    <span className="w-full text-right font-mono text-muted" title={"p50 / p90 / p99 over " + g.timedCount + " timed calls"}>
      {ms(g.latencyMs.p50)} · {ms(g.latencyMs.p90)} · {ms(g.latencyMs.p99)}
    </span>
  );
}

/** Calls as bars, success rate as a line (0-100%). Colours come from the app's theme tokens; the table below is the text fallback. */
function SeriesChart({ title, buckets, label, testId }: { title: string; buckets: PerfBucket[]; label: (start: number) => string; testId: string }) {
  const W = 480, H = 110, PAD_L = 26, PAD_B = 4, PAD_T = 6;
  const plotW = W - PAD_L - 4, plotH = H - PAD_T - PAD_B;
  const maxCalls = Math.max(1, ...buckets.map((b) => b.calls));
  const step = plotW / buckets.length;
  const total = buckets.reduce((n, b) => n + b.calls, 0);
  const line = buckets.flatMap((b, i) => (b.successRate === null ? [] : [(PAD_L + step * (i + 0.5)).toFixed(1) + "," + (PAD_T + plotH * (1 - b.successRate)).toFixed(1)]));
  return (
    <figure className="flex flex-col gap-0.5" data-testid={testId}>
      <figcaption className="flex flex-wrap items-center gap-x-3 text-[11px] text-muted">
        <span className="text-fg">{title}</span>
        <span className="flex items-center gap-1 text-[10px] text-faint"><span className="inline-block h-2 w-2 bg-accent/60" aria-hidden="true" />calls (peak {maxCalls})</span>
        <span className="flex items-center gap-1 text-[10px] text-faint"><span className="inline-block h-0.5 w-3 bg-ok" aria-hidden="true" />success rate</span>
      </figcaption>
      {total === 0 ? (
        <div className="text-[11px] text-faint">No calls in this period. The chart fills in as routed work is recorded.</div>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={title + ": " + total + " calls; bars show calls per bucket, the line shows the success rate"}>
          <title>{title}</title>
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={PAD_L} x2={W - 4} y1={PAD_T + plotH * (1 - f)} y2={PAD_T + plotH * (1 - f)} className="stroke-line" strokeWidth={0.5} />
              <text x={PAD_L - 3} y={PAD_T + plotH * (1 - f) + 3} textAnchor="end" className="fill-faint" fontSize={8}>{Math.round(f * 100)}%</text>
            </g>
          ))}
          {buckets.map((b, i) => {
            const h = (plotH * b.calls) / maxCalls;
            return (
              <rect key={b.start} x={PAD_L + step * i + 0.5} width={Math.max(1, step - 1)} y={PAD_T + plotH - h} height={h} className="fill-accent" fillOpacity={0.55}>
                <title>{label(b.start) + ": " + b.calls + " call" + (b.calls === 1 ? "" : "s") + (b.successRate === null ? "" : ", " + pct(b.successRate) + " accepted")}</title>
              </rect>
            );
          })}
          {line.length > 1 && <polyline points={line.join(" ")} fill="none" className="stroke-ok" strokeWidth={1.5} strokeLinejoin="round" />}
          {buckets.map((b, i) => b.successRate !== null && <circle key={b.start} cx={PAD_L + step * (i + 0.5)} cy={PAD_T + plotH * (1 - b.successRate)} r={1.8} className="fill-ok" />)}
        </svg>
      )}
      <details className="text-[10px] text-faint">
        <summary className="cursor-pointer">Table</summary>
        <div className="max-h-40 overflow-auto">
          <table className="w-full text-left">
            <thead><tr><th className="font-normal">When</th><th className="font-normal">Calls</th><th className="font-normal">Accepted</th></tr></thead>
            <tbody>
              {[...buckets].reverse().filter((b) => b.calls > 0).map((b) => (
                <tr key={b.start}><td>{label(b.start)}</td><td>{b.calls}</td><td>{b.successRate === null ? "" : pct(b.successRate)}</td></tr>
              ))}
              {total === 0 && <tr><td colSpan={3}>Nothing recorded.</td></tr>}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

const hourLabel = (t: number): string => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
const dayLabel = (t: number): string => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });

export function PerformanceTab() {
  const [data, setData] = useState<PerformanceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => {
    void api.performance().then((p) => { setData(p); setError(null); }).catch((e: unknown) => setError(String((e as Error).message ?? e)));
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (data === null) return <Skeleton label="Reading how routed work went…" rows={5} testId="performance-skeleton" error={error} onRetry={load} />;
  const o = data.overall;
  const b = data.brain;

  return (
    <div className="flex flex-col gap-3" data-testid="routing-performance">
      <p className="text-[11px] leading-4 text-muted">
        How routed work went, from the outcome ledger: every figure is a recorded attempt, and "accepted" is UNIVERSAL-HARNESS's own check, not the
        model's claim. Latency is shown as p50 · p90 · p99 over attempts that recorded a duration.
      </p>
      {error !== null && <div className="text-[11px] text-warn">Could not refresh: {error}</div>}

      <div className="grid grid-cols-2 gap-1 md:grid-cols-4" data-testid="perf-tiles">
        <Tile testId="perf-tile-calls" label="Attempts recorded" value={String(data.total)} sub={data.oldestAt !== null ? "since " + new Date(data.oldestAt).toLocaleDateString() : "none yet"} />
        <Tile testId="perf-tile-success" label="Accepted" value={o.count === 0 ? "n/a" : pct(o.successRate)} sub={o.count === 0 ? "nothing recorded" : o.pass + " accepted, " + o.fail + " failed"} />
        <Tile testId="perf-tile-latency" label="Median latency" value={o.latencyMs === null ? "n/a" : ms(o.latencyMs.p50)} sub={o.latencyMs === null ? "no timing recorded" : "p99 " + ms(o.latencyMs.p99)} />
        <Tile testId="perf-tile-tps" label="Tokens per second" value="n/a" sub="the ledger does not record tokens" />
      </div>

      {data.total === 0 ? (
        <div className="rounded-sm border border-line px-2 py-2 text-[11px] text-faint" data-testid="perf-empty">
          Nothing recorded yet. Send a prompt with Universal Router · Auto as the model; each attempt is recorded here with its app, model, result and duration.
        </div>
      ) : (
        <>
          <section className="flex flex-col gap-1" data-testid="perf-apps">
            <h3 className="text-[12px] text-fg">By app and model</h3>
            {data.apps.map((a) => (
              <div key={a.app} className="border-t border-line/60 py-0.5" data-testid="perf-app-row">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0 text-[10px]">
                  <button type="button" className="w-28 shrink-0 truncate text-left text-fg hover:underline" aria-expanded={open === a.app} onClick={() => setOpen(open === a.app ? null : a.app)} title={a.app}>
                    {open === a.app ? "▾ " : "▸ "}{a.app}
                  </button>
                  <span className="w-14 shrink-0 text-faint">{a.count} call{a.count === 1 ? "" : "s"}</span>
                  <Rate g={a} />
                  
                  <Latency g={a} />
                </div>
                {open === a.app && a.models.map((m) => (
                  <div key={m.model} className="flex flex-wrap items-center gap-x-1.5 gap-y-0 pl-3 text-[10px]" data-testid="perf-model-row">
                    <span className="min-w-0 w-28 shrink-0 truncate font-mono text-faint" title={m.model}>{m.model}</span>
                    <span className="w-14 shrink-0 text-faint">{m.count}</span>
                    <Rate g={m} />
                    <span className="min-w-0 flex-1 truncate text-right text-faint">{Object.entries(m.errors).map(([k, n]) => k + " " + n).join(", ")}</span>
                    <Latency g={m} />
                  </div>
                ))}
              </div>
            ))}
          </section>

          <section className="flex flex-col gap-1" data-testid="perf-errors">
            <h3 className="text-[12px] text-fg">Why attempts failed</h3>
            {data.errors.length === 0 && <div className="text-[11px] text-faint">No failures recorded.</div>}
            <div className="flex flex-wrap gap-1.5">
              {data.errors.map((e) => <Badge key={e.errorClass} tone="warn">{e.errorClass} {e.count}</Badge>)}
            </div>
          </section>

          <SeriesChart testId="perf-chart-hourly" title="Last 48 hours, per hour" buckets={data.hourly} label={hourLabel} />
          <SeriesChart testId="perf-chart-daily" title="Last 30 days, per day" buckets={data.daily} label={dayLabel} />
        </>
      )}

      <section className="flex flex-col gap-1" data-testid="perf-brain">
        <h3 className="text-[12px] text-fg">Routing brain</h3>
        {!b.enabled || !b.useBrain ? (
          <div className="text-[11px] text-faint">The OpenClaw brain is off, so the router uses its own rules. Turn it on in Routing → Brain.</div>
        ) : (
          <div className="grid grid-cols-2 gap-1 md:grid-cols-4">
            <Tile testId="perf-brain-decisions" label="Decisions" value={String(b.decisions)} />
            <Tile testId="perf-brain-fallbacks" label="Fallbacks to rules" value={String(b.fallbacks)} sub={b.fallbackRate === null ? "no brain calls yet" : pct(b.fallbackRate) + " of brain calls"} />
            <Tile testId="perf-brain-last" label="Last decision" value={b.lastDecision === null ? "none yet" : ms(b.lastDecision.latencyMs)} sub={b.lastDecision === null ? undefined : b.lastDecision.intent + ", " + b.lastDecision.level + ", " + ago(b.lastDecision.at)} />
            <Tile testId="perf-brain-warm" label="Warm-up" value={b.warmUp === null ? "not sent" : b.warmUp.state} sub={b.warmUp?.latencyMs !== undefined ? ms(b.warmUp.latencyMs) : undefined} />
          </div>
        )}
        <div className="text-[10px] text-faint">The service keeps only its last decision, so no latency distribution is shown.</div>
      </section>

      <QuotaPanel quota={data.quota} />
    </div>
  );
}
