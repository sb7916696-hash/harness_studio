/**
 * Routing → Tasks: the persistent task records (one per routed turn), newest first, and a detail section for one task.
 * Colours are honest: green only for COMPLETED (which the server only reaches after a passing or not-applicable verification).
 */
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { TaskDetailResponse, TaskView } from "@harness-studio/shared";
import { api } from "../../lib/api";
import { Badge, Skeleton } from "../primitives";
import { BUTTON } from "./shared";

type Tone = "neutral" | "ok" | "warn" | "danger" | "accent";
export const TASK_STATUS_TONE: Record<TaskView["status"], Tone> = {
  PLANNED: "neutral",
  RUNNING: "accent",
  CHECKPOINTED: "accent",
  SUSPENDED: "warn",
  AWAITING_APPROVAL: "warn",
  INTERRUPTED: "warn",
  VERIFYING: "accent",
  NEEDS_REVIEW: "warn",
  COMPLETED: "ok",
  FAILED: "danger",
  CANCELLED: "neutral",
};
const VERIFY_TONE: Record<string, Tone> = { pass: "ok", fail: "danger", unverified: "warn", "not-applicable": "neutral" };
const time = (at: number): string => new Date(at).toLocaleString();

function StatusBadge({ status }: { status: TaskView["status"] }) {
  return (
    <Badge tone={TASK_STATUS_TONE[status]} testId="task-status">
      {status.replace(/_/g, " ")}
    </Badge>
  );
}

function Section({ title, children, testId }: { title: string; children: ReactNode; testId: string }) {
  return (
    <section className="flex flex-col gap-0.5" data-testid={testId}>
      <h4 className="text-[11px] text-fg">{title}</h4>
      {children}
    </section>
  );
}
const None = ({ text }: { text: string }) => <div className="text-[10px] text-faint">{text}</div>;

function attemptTone(state: string): Tone {
  if (state === "COMPLETED") return "ok";
  if (state === "FAILED" || state === "EXHAUSTED") return "danger";
  if (state === "RUNNING" || state === "STARTING") return "accent";
  return "warn";
}

const RESUMABLE: ReadonlyArray<TaskView["status"]> = ["SUSPENDED", "INTERRUPTED", "CHECKPOINTED"];
const CANCELLABLE: ReadonlyArray<TaskView["status"]> = ["PLANNED", "RUNNING", "CHECKPOINTED", "SUSPENDED", "AWAITING_APPROVAL", "INTERRUPTED", "VERIFYING", "NEEDS_REVIEW"];

/** Approve a paused downgrade / resume the remaining work / cancel. The server decides (409 with a reason when it must refuse); the answer is shown as it came. */
function TaskActions({ id, status, onDone }: { id: string; status: TaskView["status"]; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const run = (action: "approve" | "resume" | "cancel") => {
    setBusy(action);
    setResult(null);
    void api
      .taskAction(id, action)
      .then((r) => setResult({ ok: true, text: r.unchanged ? "Nothing changed: " + r.message + " (now " + r.status + ")." : r.message + " (now " + r.status + ")." }))
      .catch((e: unknown) => setResult({ ok: false, text: String((e as Error).message ?? e) }))
      .finally(() => {
        setBusy(null);
        onDone();
      });
  };
  const awaiting = status === "AWAITING_APPROVAL";
  const canResume = RESUMABLE.includes(status);
  const canCancel = CANCELLABLE.includes(status);
  if (!awaiting && !canResume && !canCancel && result === null) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="task-actions">
      {awaiting && (
        <div className="break-words rounded-sm border border-warn/40 p-1 text-warn" data-testid="task-approval-request">
          Approval requested: this task paused instead of silently continuing on a much weaker model. Approve a lower-quality continuation (only the remaining work is done), or cancel it.
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {awaiting && <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => run("approve")} data-testid="task-approve">Approve lower-quality continuation</button>}
        {canResume && <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => run("resume")} data-testid="task-resume">Resume remaining work</button>}
        {canCancel && <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => run("cancel")} data-testid="task-cancel">Cancel task</button>}
      </div>
      {result !== null && <div role="status" className={"break-words " + (result.ok ? "text-fg" : "text-danger")} data-testid="task-action-result" data-ok={String(result.ok)}>{result.text}</div>}
    </div>
  );
}

function TaskDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<TaskDetailResponse["task"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api
      .task(id)
      .then((r) => {
        setData(r.task);
        setError(null);
      })
      .catch((e: unknown) => setError(String((e as Error).message ?? e)));
  }, [id]);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);
  if (data === null) return <div data-testid="task-detail"><Skeleton label="Reading the task…" rows={5} testId="task-detail-skeleton" error={error} onRetry={load} /></div>;
  const v = data.finalVerification;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-surface-2 p-2 text-[10px]" data-testid="task-detail">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={data.status} />
        <Badge>{data.complexity}</Badge>
        <span className="min-w-0 flex-1 truncate font-mono text-faint" title={data.taskId}>{data.taskId}</span>
        <button type="button" className={BUTTON} onClick={onClose} data-testid="task-detail-close">Close</button>
      </div>
      <div className="break-words text-[11px] text-fg" data-testid="task-detail-request">{data.request}</div>
      {data.note !== null && <div className="break-words rounded-sm border border-warn/40 p-1 text-warn" data-testid="task-note">{data.note}</div>}
      <TaskActions id={data.taskId} status={data.status} onDone={load} />

      <Section title={"Attempts (" + data.attempts.length + ")"} testId="task-attempts">
        {data.attempts.length === 0 && <None text="No attempt has started." />}
        {data.attempts.map((a) => (
          <div key={a.attemptId} className="flex flex-wrap items-center gap-x-2 border-t border-line/60 py-0.5" data-testid="task-attempt">
            <Badge tone={attemptTone(a.state)}>{a.state}</Badge>
            <span className="text-fg">{a.app}</span>
            <span className="text-faint">{a.provider}</span>
            <span className="break-all font-mono text-faint">{a.model ?? "default model"}</span>
            <span className="text-faint">effort {a.effort ?? "default"}</span>
            <span className="text-faint">via {a.connectionMethod}</span>
            <span className="text-faint">{time(a.startedAt)}{a.endedAt !== null ? " → " + time(a.endedAt) : " → not ended"}</span>
            {a.failure !== null && <span className="basis-full break-words text-danger">{a.failure.scope}: {a.failure.reason}</span>}
          </div>
        ))}
      </Section>

      <Section title={"Fallbacks (" + data.fallbacks.length + ")"} testId="task-fallbacks">
        {data.fallbacks.length === 0 && <None text="No fallback was needed." />}
        {data.fallbacks.map((f, i) => (
          <div key={i} className="flex flex-wrap gap-x-2 border-t border-line/60 py-0.5" data-testid="task-fallback">
            <span className="break-all text-fg">{f.from} → {f.to ?? "nothing left"}</span>
            <Badge>{f.tier}</Badge>
            <span className="break-words text-faint">{f.reason}</span>
          </div>
        ))}
      </Section>

      <Section title="Work" testId="task-work">
        <div className="break-words"><span className="text-faint">Completed: </span>{data.completed.length === 0 ? "nothing recorded" : data.completed.join("; ")}</div>
        <div className="break-words"><span className="text-faint">Remaining: </span>{data.remaining.length === 0 ? "nothing recorded" : data.remaining.join("; ")}</div>
      </Section>

      <Section title={"File changes (" + data.fileChanges.length + ")"} testId="task-files">
        {data.fileChanges.length === 0 && <None text="No file changes recorded." />}
        {data.fileChanges.map((f) => (
          <div key={f.path} className="break-all font-mono" data-testid="task-file"><span className="text-faint">{f.status} </span>{f.path}</div>
        ))}
      </Section>

      <Section title={"Tests (" + data.tests.length + ")"} testId="task-tests">
        {data.tests.length === 0 && <None text="No test run recorded." />}
        {data.tests.map((t, i) => (
          <div key={i} className="flex flex-wrap gap-x-2" data-testid="task-test">
            <Badge tone={t.result === "passed" ? "ok" : "danger"}>{t.result}</Badge>
            <span className="break-all font-mono">{t.command}</span>
          </div>
        ))}
      </Section>

      <Section title="Final verification" testId="task-verification">
        {v === null ? (
          <None text="Not verified yet." />
        ) : (
          <div className="flex flex-wrap gap-x-2">
            <Badge tone={VERIFY_TONE[v.status] ?? "neutral"}>{v.status}</Badge>
            {v.command !== null && <span className="break-all font-mono">{v.command}</span>}
            <span className="break-words text-faint">{v.detail}</span>
          </div>
        )}
      </Section>

      <Section title={"Events (" + data.events.length + ")"} testId="task-events">
        {data.events.map((e) => (
          <div key={e.id} className="flex flex-wrap gap-x-2 border-t border-line/60 py-0.5" data-testid="task-event">
            <span className="text-faint">{time(e.at)}</span>
            <span className="text-fg">{e.type}</span>
            {Object.keys(e.detail).length > 0 && <span className="min-w-0 break-all font-mono text-faint">{JSON.stringify(e.detail).slice(0, 200)}</span>}
          </div>
        ))}
      </Section>
    </div>
  );
}

export function TasksTab() {
  const [tasks, setTasks] = useState<TaskView[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api
      .tasks()
      .then((r) => {
        setTasks(r.tasks);
        setError(null);
      })
      .catch((e: unknown) => setError(String((e as Error).message ?? e)));
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (tasks === null) return <div data-testid="routing-tasks"><Skeleton label="Reading the tasks…" rows={5} testId="tasks-skeleton" error={error} onRetry={load} /></div>;
  return (
    <div className="flex flex-col gap-3" data-testid="routing-tasks">
      <p className="text-[11px] leading-4 text-muted">
        Each routed turn is a task. RUNNING appears only while an execution is really live; after a restart, unfinished work shows as
        INTERRUPTED. A task is COMPLETED only after its final verification passed (or did not apply).
      </p>
      <div className="flex items-center gap-2 text-[11px]">
        <span className="text-faint">{tasks.length} task{tasks.length === 1 ? "" : "s"}, newest first</span>
        <button type="button" className={BUTTON + " ml-auto"} onClick={load} data-testid="tasks-refresh">Refresh</button>
      </div>
      {error !== null && <div className="text-[11px] text-danger">{error}</div>}
      {tasks.length === 0 && <div className="text-[11px] text-faint" data-testid="tasks-empty">No tasks yet. They appear after a prompt is routed.</div>}
      <div className="flex flex-col">
        {tasks.map((t) => (
          <button
            key={t.taskId}
            type="button"
            onClick={() => setOpenId(openId === t.taskId ? null : t.taskId)}
            aria-expanded={openId === t.taskId}
            className={"flex min-w-0 flex-col gap-0.5 border-t border-line/60 py-1 text-left text-[10px] hover:bg-surface-2 " + (openId === t.taskId ? "bg-surface-2" : "")}
            data-testid="task-row"
            data-status={t.status}
          >
            <span className="flex flex-wrap items-center gap-1.5">
              <StatusBadge status={t.status} />
              <Badge>{t.complexity}</Badge>
              <span className="text-faint" data-testid="task-attempts-count">{t.attempts} attempt{t.attempts === 1 ? "" : "s"}</span>
              <span className="text-faint" data-testid="task-fallbacks-count">{t.fallbacks} fallback{t.fallbacks === 1 ? "" : "s"}</span>
              <span className="text-faint" data-testid="task-verification-status">verification: {t.verification ?? "none"}</span>
              <span className="ml-auto text-faint">{time(t.createdAt)}</span>
            </span>
            <span className="line-clamp-2 break-words text-[11px] text-fg" data-testid="task-request">{t.request}</span>
          </button>
        ))}
      </div>
      {openId !== null && <TaskDetail id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}
