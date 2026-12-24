/**
 * Right dock: the Context panel. It shows what this session is using (model,
 * context window, tokens, cost, plan). Extension management lives in the
 * header's Extensions menu.
 */
import { useMemo } from "react";
import { formatCost, formatDuration, formatTokens, percent } from "../lib/format";
import { useApp } from "../store/app";
import { useSession } from "../store/session";
import { Icon } from "./icons";
import { Badge } from "./primitives";

export function Inspector() {
  const detail = useSession((s) => s.detail);
  const usage = useSession((s) => s.usage);
  const todos = useSession((s) => s.todos);
  const contextBudget = useSession((s) => s.contextBudget);
  const lastTurnMs = useSession((s) => s.lastTurnMs);
  const compact = useSession((s) => s.compact);
  const hasSession = useSession((s) => s.id !== null);
  const providers = useApp((s) => s.providers);
  const setInspectorOpen = useApp((s) => s.setInspectorOpen);

  const provider = providers.find((p) => p.id === detail?.providerId);
  const model = provider?.models.find((m) => m.id === detail?.modelId);
  const window = contextBudget !== null && contextBudget.contextWindow > 0 ? contextBudget.contextWindow : model?.contextWindow ?? 0;
  const used = contextBudget?.estimatedTokens ?? 0;
  const pct = window > 0 ? percent(used, window) : 0;

  const messages = detail?.messages.length ?? 0;
  const tools = useMemo(() => (detail?.toolCalls.length ?? 0), [detail]);
  const checkpoints = detail?.checkpoints.length ?? 0;

  const exportTranscript = (): void => {
    if (detail === null) return;
    const blob = new Blob([JSON.stringify({ title: detail.title, provider: detail.providerId, model: detail.modelId, messages: detail.messages, toolCalls: detail.toolCalls }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = (detail.title || "session").replace(/[^\w.-]+/g, "-") + ".json";
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside className="flex h-full w-[300px] shrink-0 flex-col border-l border-line bg-surface" data-testid="inspector">      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-2">
        <Icon name="activity" size={12} />
        <span className="font-mono text-[11px] uppercase tracking-wider text-muted">Context</span>
        <button
          type="button"
          aria-label="Hide context panel"
          className="ml-auto text-faint hover:text-fg"
          onClick={() => setInspectorOpen(false)}
          data-testid="inspector-close"
        >
          <Icon name="x" size={12} />
        </button>
      </div>

      <div className="hs-scroll min-h-0 flex-1 overflow-y-auto p-2">
        <Section title="Session">
          <Row label="Session" value={detail?.title ?? "—"} />
          <Row label="Provider" value={provider?.displayName ?? detail?.providerId ?? "—"} />
          <Row label="Model" value={model?.displayName ?? detail?.modelId ?? "—"} mono />
          <Row label="Mode" value={detail?.mode ?? "default"} />
          {lastTurnMs !== null && <Row label="Last run" value={formatDuration(lastTurnMs)} />}
        </Section>

        <Section title="Context window">
          <div className="flex items-baseline justify-between font-mono text-[11px] text-muted">
            <span className="text-fg">{formatTokens(used)}</span>
            <span className="text-faint">{window > 0 ? "/ " + formatTokens(window) : "unknown window"}</span>
          </div>
          <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-surface-3">
            <span
              className={"block h-full rounded-full " + (pct > 85 ? "bg-danger" : pct > 65 ? "bg-warn" : "bg-accent")}
              style={{ width: Math.max(2, pct) + "%" }}
            />
          </span>
          <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-faint">
            <span>{pct}% used</span>
            {contextBudget?.compacted === true && <span className="text-warn">compacted</span>}
          </div>
          <button
            type="button"
            onClick={() => void compact()}
            disabled={!hasSession}
            className="mt-2 h-6 w-full rounded-sm border border-line bg-surface-2 font-mono text-[11px] text-muted enabled:hover:border-line-strong enabled:hover:text-fg disabled:opacity-50"
            data-testid="context-compact"
          >
            Compact now
          </button>
        </Section>

        <Section title="Usage">
          <Row label="Input" value={formatTokens(usage.inputTokens)} mono />
          <Row label="Output" value={formatTokens(usage.outputTokens)} mono />
          <Row label="Cost" value={formatCost(usage.costUsd)} mono />
          <Row label="Messages" value={String(messages)} mono />
          <Row label="Tool calls" value={String(tools)} mono />
          <Row label="Checkpoints" value={String(checkpoints)} mono />
        </Section>

        <Section title={todos.length === 0 ? "Plan" : "Plan · " + todos.filter((t) => t.status === "completed").length + "/" + todos.length}>
          {todos.length === 0 ? (
            <p className="px-1 text-[10.5px] leading-4 text-faint">
              The agent writes a short plan here when a task is big enough to need one.
            </p>
          ) : (
            todos.map((todo) => (
              <div
                key={todo.id}
                data-testid="todo-item"
                data-status={todo.status}
                className="flex items-start gap-1.5 py-0.5 text-[11px]"
              >
                <span
                  className={
                    "mt-0.5 inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[3px] border " +
                    (todo.status === "completed"
                      ? "border-ok/50 bg-ok/15 text-ok"
                      : todo.status === "in_progress"
                        ? "border-accent/60 bg-accent/15 text-accent"
                        : "border-line text-transparent")
                  }
                >
                  {todo.status === "completed" ? <Icon name="check" size={8} /> : null}
                </span>
                <span className={todo.status === "completed" ? "text-faint line-through" : "text-fg"}>
                  {todo.content}
                </span>
              </div>
            ))
          )}
        </Section>

        <button
          type="button"
          onClick={exportTranscript}
          className="mt-2 inline-flex h-6 w-full items-center justify-center gap-1.5 rounded-sm border border-line bg-surface-2 font-mono text-[10px] text-muted hover:border-line-strong hover:text-fg"
          data-testid="context-export"
        >
          <Icon name="download" size={11} />
          Export transcript
        </button>

        <p className="mt-3 px-1 text-[10.5px] leading-4 text-faint">
          Everything here belongs to this session. The context window is what the model can hold right now,
          not the sum of every request.
        </p>
      </div>
    </aside>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-3">
      <h3 className="px-1 pb-1 font-mono text-[10px] uppercase tracking-wider text-faint">{title}</h3>
      <div className="flex flex-col gap-0.5 px-1">{children}</div>
    </section>
  );
}

function Row({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center gap-2 py-0.5 text-[11px]">
      <span className="shrink-0 text-muted">{label}</span>
      <span className={"ml-auto truncate text-right " + (mono ? "font-mono text-fg" : "text-fg")} title={value}>
        {value}
      </span>
    </div>
  );
}

/** Kept exported for older imports. */
export function ContextBadge({ label }: { label: string }) {
  return <Badge>{label}</Badge>;
}
