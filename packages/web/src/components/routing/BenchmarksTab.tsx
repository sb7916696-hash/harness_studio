/**
 * Routing → Benchmarks: public benchmark data (where each model stands), a way to measure your own apps on a few tiny read-only
 * prompts, and the benchmark file import from the old screen. Nothing here runs by itself: refreshing and measuring are your clicks.
 */
import { useCallback, useEffect, useState } from "react";
import type { BenchmarkPlanRow, BenchmarkRunReport, BenchmarkTargetResult, BenchmarksResponse, RouterCandidateView } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { askConfirm } from "../../lib/confirm";
import { openInHarnessBrowser } from "../../lib/harness-browser";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BenchmarkFilePanel } from "./BenchmarkFilePanel";
import { BUTTON } from "./shared";

const COST_TONE = { local: "ok", free: "ok", quota: "accent", unknown: "warn", paid: "warn" } as const;

const isMeasured = (r: BenchmarkPlanRow | BenchmarkTargetResult): r is BenchmarkTargetResult => "results" in r;

function when(at: number): string {
  return new Date(at).toLocaleString();
}

export function BenchmarksTab({ onImported, onReset }: { onImported: () => void; onReset: () => void }) {
  const toastNow = useApp((s) => s.toastNow);
  const insertIntoComposer = useApp((s) => s.insertIntoComposer);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const [data, setData] = useState<BenchmarksResponse | null>(null);
  const [apps, setApps] = useState<RouterCandidateView[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [report, setReport] = useState<BenchmarkRunReport | null>(null);
  const [busy, setBusy] = useState<"refresh" | "plan" | "run" | null>(null);

  const load = useCallback(() => {
    setFailure(null);
    void api.benchmarks().then(setData).catch((e: unknown) => setFailure(errorText(e)));
    void api.inventoryCandidates().then((r) => setApps(r.candidates.filter((c) => c.source === "app" && c.routable))).catch(() => setApps([]));
  }, []);
  useEffect(load, [load]);

  const refresh = (force: boolean) => {
    setBusy("refresh");
    void api.refreshBenchmarks(force)
      .then(() => api.benchmarks())
      .then((d) => {
        setData(d);
        if (d.status.lastAttempt !== null && !d.status.lastAttempt.ok) toastNow("Some benchmark sources could not be reached: " + Object.keys(d.status.lastAttempt.errors).join(", ") + ". Their earlier data is kept.", "error");
      })
      .catch((e: unknown) => toastNow(errorText(e), "error"))
      .finally(() => setBusy(null));
  };

  const askAgent = () => {
    const ids = (data?.status.sourceStatus ?? []).map((s) => s.id);
    const pages = ids.length > 0 ? " (" + ids.join(", ") + ")" : "";
    insertIntoComposer(
      "Check the public model benchmark leaderboards" + pages + " in the harness browser and tell me where my configured models stand and whether any routing level should change. " +
        "Use the Browser tool for every page — do not open my system browser or another app — and cite each figure with its source and date.",
    );
    setSettingsOpen(false);
    toastNow("Added a leaderboard check to the composer.", "info");
  };

  const chosen = (apps ?? []).filter((a) => picked[a.app] === true);
  const measure = async (dryRun: boolean) => {
    if (chosen.length === 0) return;
    if (
      !dryRun &&
      !(await askConfirm({
        title: "Run the benchmark?",
        message:
          "Send " +
          (data?.prompts.length ?? 3) +
          " tiny read-only prompts to " +
          chosen.map((c) => c.appName).join(", ") +
          "? Apps on a subscription or a daily allowance spend a little of it. No files are written and no sign-in screen is opened.",
        confirmLabel: "Run benchmark",
      }))
    ) {
      return;
    }
    setBusy(dryRun ? "plan" : "run");
    void api.runBenchmarks({ targets: chosen.map((c) => ({ kind: "cli" as const, agentId: c.app, ...(dryRun ? {} : { confirmPaid: true }) })), dryRun })
      .then(setReport)
      .catch((e: unknown) => toastNow(errorText(e), "error"))
      .finally(() => setBusy(null));
  };

  if (data === null) return <Skeleton label="Reading the benchmark data…" rows={5} testId="benchmarks-skeleton" error={failure} onRetry={load} />;
  const { status } = data;
  const sourceUrlById = new Map(status.sources.map((s) => [s.id, s.sourceUrl]));

  return (
    <div className="flex flex-col gap-3" data-testid="routing-benchmarks">
      <section className="flex flex-col gap-1.5" data-testid="benchmarks-public">
        <div className="flex items-center gap-2">
          <h3 className="text-[12px] text-fg">Public benchmark data</h3>
          <button type="button" className={BUTTON + " ml-auto"} onClick={askAgent} data-testid="benchmarks-ask-agent" title="Put a leaderboard check in the composer; the agent reads each page in the harness browser">Check with the agent</button>
          <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => refresh(false)} data-testid="benchmarks-refresh">{busy === "refresh" ? "Fetching…" : "Refresh"}</button>
        </div>
        <p className="text-[11px] leading-4 text-muted">
          Where models stand on several public leaderboards (general and coding); a model's score is the mean of its standing in each one that lists it clearly. It is fetched by itself on start and once a day (and when you press Refresh); a saved copy that ships with the app is used until then. The scores are kept as numbers with their source and used to
          calibrate each model's level (LOW to EXTRA). A model the leaderboard does not list clearly stays unmeasured; names are never guessed.
        </p>
        {status.sourceStatus.every((s) => s.ok === null) && <div className="text-[11px] text-faint">Nothing fetched yet.</div>}
        {status.sourceStatus.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="benchmarks-source">
            <span className="text-fg">{s.id}</span>
            <Badge tone="neutral">{s.kind}</Badge>
            {s.ok === null ? <span className="text-faint">not fetched yet</span> : <Badge tone="neutral">{s.entries} models</Badge>}
            {s.ok === false && <span className="text-warn">{s.error ?? "failed"}{s.entries > 0 ? " (earlier data kept)" : ""}</span>}
            {s.metric !== undefined && <span className="text-faint">{s.metric}{s.publishedAt !== undefined ? " · published " + s.publishedAt : ""}{s.ageHours !== undefined ? " · fetched " + (s.ageHours < 1 ? "just now" : s.ageHours + " h ago") : ""}</span>}
            {sourceUrlById.get(s.id) !== undefined && (
              <button
                type="button"
                className="ml-auto font-mono text-[10px] text-accent hover:underline"
                title="Open this leaderboard in the harness browser; the agent reads it from the same page"
                onClick={() => openInHarnessBrowser(sourceUrlById.get(s.id)!)}
                data-testid={"benchmarks-open-" + s.id}
              >
                open
              </button>
            )}
          </div>
        ))}
        {status.lastAttempt !== null && !status.lastAttempt.ok && (
          <div className="text-[10px] text-warn" data-testid="benchmarks-error">
            Last attempt {when(status.lastAttempt.at)} failed: {Object.values(status.lastAttempt.errors).join("; ") || "unknown error"}. The earlier data is kept.
          </div>
        )}
      </section>

      <section className="flex flex-col gap-1.5" data-testid="benchmarks-measure">
        <h3 className="text-[12px] text-fg">Measure your own apps</h3>
        <p className="text-[11px] leading-4 text-muted">
          Sends {data.prompts.length} tiny read-only prompts to each app you pick and records speed, success and whether the answer made sense. "Preview"
          shows what would run without calling anything. An app is never driven through a terminal, so no sign-in screen or web page can open.
        </p>
        {apps === null && <Skeleton label="Looking for apps you can measure…" rows={2} testId="benchmarks-apps-skeleton" />}
        {apps?.length === 0 && <div className="text-[11px] text-faint">No usable app found to measure. Scan for apps first.</div>}
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {(apps ?? []).map((a) => (
            <label key={a.app} className="flex items-center gap-1 text-[11px] text-muted">
              <input type="checkbox" checked={picked[a.app] === true} onChange={(e) => setPicked({ ...picked, [a.app]: e.target.checked })} data-testid={"benchmarks-pick-" + a.app} />
              {a.appName}
            </label>
          ))}
        </div>
        <div className="flex gap-1.5">
          <button type="button" className={BUTTON} disabled={busy !== null || chosen.length === 0} onClick={() => void measure(true)} data-testid="benchmarks-preview">{busy === "plan" ? "Planning…" : "Preview"}</button>
          <button type="button" className={BUTTON} disabled={busy !== null || chosen.length === 0} onClick={() => void measure(false)} data-testid="benchmarks-run">{busy === "run" ? "Measuring…" : "Measure…"}</button>
        </div>
        {report !== null && (
          <div className="flex flex-col gap-0.5" data-testid="benchmarks-report" data-dry-run={report.dryRun}>
            <div className="text-[10px] text-faint">
              {report.dryRun ? "Preview only, nothing was called" : "Measured"} · {report.totalCalls} call{report.totalCalls === 1 ? "" : "s"} · up to {report.limits.maxTokens} tokens each
            </div>
            {(report.dryRun ? report.plan : report.results).map((r: BenchmarkPlanRow | BenchmarkTargetResult) => (
              <div key={r.label} className="flex flex-wrap items-center gap-1.5 border-t border-line/60 py-0.5 text-[10px]" data-testid="benchmarks-row" data-decision={r.decision}>
                <span className="font-mono text-fg">{r.label}</span>
                <Badge tone={COST_TONE[r.cost]}>{r.cost}</Badge>
                <Badge tone={r.decision === "run" ? "ok" : "neutral"}>{r.decision === "run" ? (report.dryRun ? "would run" : "ran") : "skipped"}</Badge>
                {isMeasured(r) && !report.dryRun && (
                  <span className="text-muted">{r.passed}/{r.results.length} sensible{r.medianLatencyMs !== null ? " · median " + (r.medianLatencyMs >= 1000 ? (r.medianLatencyMs / 1000).toFixed(1) + " s" : r.medianLatencyMs + " ms") : ""}</span>
                )}
                {r.reason !== "" && <span className="text-faint">{r.reason}</span>}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-1">
        <h3 className="text-[12px] text-fg">Your own benchmark file</h3>
        <BenchmarkFilePanel onImported={onImported} onReset={onReset} onToast={toastNow} />
      </section>
    </div>
  );
}
