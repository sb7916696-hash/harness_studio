/**
 * Routing → Live → "Why this order": for each kind of task (easy, medium, hard) every model the router could use, best first, with the
 * reasons: its level (LOW to EXTRA) and what that level rests on, how well the level fits the task, the daily window, how reliable it
 * has been, what it costs, and whether it is resting. Nothing here is guessed by the screen: it is the router's own explanation.
 */
import { useCallback, useEffect, useState } from "react";
import type { RankedCandidateView, RankingResponse } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { Badge, Skeleton } from "../primitives";

type Difficulty = "easy" | "medium" | "hard";
const DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];
const LEVEL_TONE: Record<string, "neutral" | "ok" | "accent" | "warn" | "danger"> = { low: "neutral", medium: "ok", high: "accent", max: "warn", extra: "danger" };
const BASIS_TEXT = { override: "set by you", benchmark: "measured", estimate: "estimated" };

function Row({ c }: { c: RankedCandidateView }) {
  const e = c.explain;
  const resting = e.rest !== null;
  return (
    <div className={"border-t border-line/60 py-1 " + (resting ? "border-l-2 border-l-warn pl-1.5" : "")} data-testid="ranking-row" data-rank={c.rank} data-level={e.level} data-resting={resting}>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="w-4 shrink-0 text-right text-faint">{c.rank}</span>
        <span className="min-w-0 flex-1 truncate text-fg" title={c.label}>{c.label}</span>
        <Badge tone={LEVEL_TONE[e.level] ?? "neutral"}>{e.level.toUpperCase()}</Badge>
        <span
          className="text-[10px] text-faint"
          title={e.levelBasis === "benchmark" ? "score " + (e.levelScore ?? "?") + " from " + (e.levelSources ?? []).join(", ") : e.levelBasis === "estimate" ? "estimated from catalog data, not measured (never above HIGH)" : "chosen by you"}
        >
          {BASIS_TEXT[e.levelBasis]}
        </span>
        <span className="text-[10px] text-muted" title="how well this level fits the task">fit {e.fit > 0 ? "+" : ""}{e.fit}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pl-5 text-[10px] text-faint">
        <span>{e.cost}</span>
        {e.windowMin !== null && <span>{e.windowMin === 0 ? "window used up" : e.windowMin + " min left"}</span>}
        {e.reliability !== null && <span>{Math.round(e.reliability * 100)}% reliable</span>}
        {resting && <span className="text-warn">resting: {e.rest!.reason} · back {new Date(e.rest!.until).toLocaleTimeString()}</span>}
      </div>
      {e.reasons.length > 0 && (
        <details className="pl-5 text-[10px] text-faint">
          <summary className="cursor-pointer">why</summary>
          <ul className="list-disc pl-4">
            {e.reasons.map((r, i) => <li key={i}>{r}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

export function RankingPanel() {
  const [difficulty, setDifficulty] = useState<Difficulty>("medium");
  const [data, setData] = useState<RankingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void api.ranking(difficulty).then((r) => { setData(r); setError(null); }).catch((e: unknown) => setError(String((e as Error).message ?? e)));
  }, [difficulty]);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  return (
    <section className="flex flex-col gap-1" data-testid="ranking-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[12px] text-fg">Why this order</h3>
        <div role="tablist" aria-label="Task difficulty" className="ml-auto flex gap-1">
          {DIFFICULTIES.map((d) => (
            <button
              key={d}
              type="button"
              role="tab"
              aria-selected={difficulty === d}
              onClick={() => setDifficulty(d)}
              className={"h-5 rounded-sm px-2 text-[10px] " + (difficulty === d ? "bg-surface-3 text-fg" : "text-muted hover:text-fg")}
              data-testid={"ranking-" + d}
            >
              {d}
            </button>
          ))}
        </div>
      </div>
      <p className="text-[10px] leading-4 text-faint">
        For {difficulty === "easy" ? "an" : "a"} {difficulty} task: every model the router can use, best first. Easy work prefers cheaper, faster models and spares the strong ones;
        hard work needs HIGH, MAX or EXTRA first. An "estimated" level comes from catalog data and is never shown above HIGH.
      </p>
      {error !== null && <div className="text-[10px] text-warn">{error}</div>}
      {error === null && data?.level !== difficulty && <Skeleton label={"Ranking the models for a " + difficulty + " task…"} rows={3} testId="ranking-skeleton" />}
      {data !== null && data.level === difficulty && data.candidates.length === 0 && <div className="text-[11px] text-faint" data-testid="ranking-empty">No model can take {difficulty === "easy" ? "an" : "a"} {difficulty} task right now.{data.leftOut !== "" ? " Left out: " + data.leftOut : ""}</div>}
      {data?.level === difficulty && data.candidates.map((c) => <Row key={c.key} c={c} />)}
      {data !== null && data.level === difficulty && data.candidates.length > 0 && data.leftOut !== "" && <div className="text-[10px] text-faint" data-testid="ranking-left-out">Left out: {data.leftOut}</div>}
    </section>
  );
}
