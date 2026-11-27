/**
 * Routing → Outcomes: the ledger of how each routed attempt ended (+1 pass, −1 fail) and the reliability score it produces.
 * Reliability only breaks ties between equally ranked apps; the router's rules stay in charge.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { OutcomeView, ReliabilityRowView } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { Badge, Skeleton } from "../primitives";
import { BUTTON, INPUT } from "./shared";

const LEVEL_TONE = { easy: "ok", medium: "accent", hard: "warn" } as const;

function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 90) return s + "s ago";
  if (s < 5400) return Math.round(s / 60) + " min ago";
  if (s < 129_600) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86_400) + " d ago";
}

export function OutcomesTab() {
  const [outcomes, setOutcomes] = useState<OutcomeView[] | null>(null);
  const [total, setTotal] = useState(0);
  const [reliability, setReliability] = useState<ReliabilityRowView[]>([]);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void Promise.all([api.outcomes(200), api.reliability()])
      .then(([o, r]) => {
        setOutcomes(o.outcomes);
        setTotal(o.total);
        setReliability(r.reliability);
        setError(null);
      })
      .catch((e: unknown) => setError(String((e as Error).message ?? e)));
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const needle = filter.trim().toLowerCase();
  const shown = useMemo(() => (outcomes ?? []).filter((o) => needle === "" || (o.app + " " + o.model + " " + o.intent).toLowerCase().includes(needle)), [outcomes, needle]);
  const rows = useMemo(
    () => reliability.filter((r) => needle === "" || (r.app + " " + r.model + " " + r.intent).toLowerCase().includes(needle)).sort((a, b) => b.confidence - a.confidence || b.effectiveN - a.effectiveN).slice(0, 60),
    [reliability, needle],
  );
  const passes = shown.filter((o) => o.result === "pass").length;

  if (outcomes === null) return <Skeleton label="Reading the outcomes…" rows={5} testId="outcomes-skeleton" error={error} onRetry={load} />;

  return (
    <div className="flex flex-col gap-3" data-testid="routing-outcomes">
      <p className="text-[11px] leading-4 text-muted">
        Every routed attempt is recorded here: which app and model, how hard the prompt was, and whether the answer was accepted
        (+1) or not (−1). "Accepted" is UNIVERSAL-HARNESS's own check of the attempt, not the model's claim. Prompt text is never stored. Older
        results count for less (a 14-day half-life), and quota or sign-in failures are not held against a model's quality.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by app, model or intent" className={INPUT + " w-56"} data-testid="outcomes-filter" />
        <span className="text-faint">{total} recorded · showing {shown.length}{shown.length > 0 ? " · " + Math.round((passes / shown.length) * 100) + "% accepted" : ""}</span>
        <a className={BUTTON + " ml-auto inline-flex items-center"} href="/api/outcomes/triage.jsonl" download="triage.jsonl" title="Labelled rows for a later round of training the routing model">Export labelled rows</a>
      </div>

      <section className="flex flex-col gap-1">
        <h3 className="text-[12px] text-fg">Reliability</h3>
        {rows.length === 0 && <div className="text-[11px] text-faint">Nothing scored yet. Scores appear after tasks have been routed.</div>}
        {rows.map((r) => (
          <div key={r.app + "|" + r.model + "|" + r.intent + "|" + r.level} className="flex items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]" data-testid="reliability-row">
            <span className="w-28 shrink-0 truncate text-fg" title={r.app}>{r.app}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-faint" title={r.model}>{r.model}</span>
            <span className="text-faint">{r.intent}</span>
            <Badge tone={LEVEL_TONE[r.level]}>{r.level}</Badge>
            <span className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-3" title={"score " + r.score.toFixed(2)}>
              <span className={"block h-full " + (r.score >= 0.7 ? "bg-ok" : r.score >= 0.4 ? "bg-accent" : "bg-danger")} style={{ width: Math.round(r.score * 100) + "%" }} />
            </span>
            <span className="w-9 text-right text-muted">{Math.round(r.score * 100)}%</span>
            <span className="w-24 text-right text-faint" title="passes / fails, and how much of the score is evidence rather than a starting guess">{r.passes}✓ {r.fails}✗ · {Math.round(r.confidence * 100)}% sure</span>
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-1">
        <h3 className="text-[12px] text-fg">Recent outcomes</h3>
        {shown.length === 0 && <div className="text-[11px] text-faint">No outcomes yet.</div>}
        {shown.slice(0, 80).map((o) => (
          <div key={o.id} className="flex items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]" data-testid="outcome-row" data-result={o.result}>
            <Badge tone={o.result === "pass" ? "ok" : "danger"}>{o.result === "pass" ? "+1" : "−1"}</Badge>
            <span className="w-28 shrink-0 truncate text-fg" title={o.app}>{o.app}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-faint" title={o.model}>{o.model}</span>
            <span className="text-faint">{o.intent}</span>
            <Badge tone={LEVEL_TONE[o.level]}>{o.level}</Badge>
            {o.errorClass !== "none" && <span className="text-warn">{o.errorClass}</span>}
            <span className="w-12 text-right text-faint">{o.durationMs >= 1000 ? Math.round(o.durationMs / 1000) + "s" : o.durationMs + "ms"}</span>
            <span className="w-16 text-right text-faint">{ago(o.at)}</span>
          </div>
        ))}
      </section>
    </div>
  );
}
