/** Routing → Live: what each level would pick now, the agents Harness-Studio connected, what is resting, and recent routing. */
import { useCallback, useEffect, useState } from "react";
import type { CliRouterView, RouterView } from "@harness-studio/shared";
import { api } from "../../lib/api";
import { askConfirm } from "../../lib/confirm";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { AutopilotLine } from "./AutopilotTab";
import { QuotaPanel } from "./QuotaPanel";
import { RankingPanel } from "./RankingPanel";
import { BUTTON } from "./shared";

/** What the router did lately, what is on cooldown, and what each level would pick now. */
export function LiveTab() {
  const toastNow = useApp((s) => s.toastNow);
  const [state, setState] = useState<CliRouterView | null>(null);
  const [settings, setSettings] = useState<RouterView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useCallback(() => {
    void api.cliRouter().then((s) => { setState(s); setFailure(null); }).catch((e: unknown) => setFailure(errorText(e)));
    void api.router().then(setSettings).catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 3000);
    return () => window.clearInterval(timer);
  }, [load]);
  if (state === null) {
    return (
      <section className="flex flex-col gap-1.5" data-testid="router-cli">
        <AutopilotLine />
        <QuotaPanel />
        <RankingPanel />
        <Skeleton label="Reading the router…" rows={4} testId="live-skeleton" error={failure} onRetry={load} />
      </section>
    );
  }
  const LEVEL_TONE = { easy: "ok", medium: "accent", hard: "warn" } as const;
  return (
    <section className="flex flex-col gap-1.5" data-testid="router-cli">
      <AutopilotLine />
      <QuotaPanel />
      <RankingPanel />
      <h3 className="text-[12px] text-fg">Router</h3>
      {state.preparing !== null && (
        <div className="rounded-sm border border-accent/40 px-1.5 py-1 text-[11px] text-accent" data-testid="router-preparing">
          Getting the agents on this device ready: {state.preparing}… Prompts wait for this.
        </div>
      )}
      <div className="grid grid-cols-1 gap-1 md:grid-cols-3">
        {(["easy", "medium", "hard"] as const).map((level) => (
          <div key={level} className="rounded-sm border border-line px-1.5 py-1" data-testid={"router-level-" + level}>
            <Badge tone={LEVEL_TONE[level]}>{level}</Badge>
            {state.preview[level].length === 0 && <div className="mt-0.5 text-[10px] text-faint">no model free</div>}
            {state.preview[level].slice(0, 3).map((c, i) => (
              <div key={c.key} className="mt-0.5 truncate text-[10px] text-muted" title={c.why}>
                {i + 1}. <span className={i === 0 ? "text-fg" : ""}>{c.label}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {settings !== null && (
        <div className="flex flex-col gap-0.5">
          <label className="flex items-center gap-1.5 text-[11px] text-muted" data-testid="router-owned-writes">
            <input
              type="checkbox"
              checked={settings.harnessOwnedWrites}
              onChange={(e) => void api.saveRouter({ harnessOwnedWrites: e.target.checked }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"))}
            />
            Require harness-owned writes: file changes go through Harness-Studio's own checkpointed tools
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-muted" data-testid="router-desktop-only">
            <input
              type="checkbox"
              checked={settings.desktopOnly === true}
              onChange={(e) => void api.saveRouter({ desktopOnly: e.target.checked }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"))}
            />
            Desktop apps only (test scope): no CLI agent is scanned or started, and no provider model is offered
          </label>
        </div>
      )}
      {state.connections.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="router-connections">
          <div className="flex items-center text-[11px] text-muted">
            CLI agents Harness-Studio connected itself (each proved with a real task on this start)
            <button type="button" className={BUTTON + " ml-auto"} onClick={() => void api.retryConnections().then(() => toastNow("Trying every agent again", "info")).catch((e: unknown) => toastNow(errorText(e), "error"))}>Try again</button>
          </div>
          {state.connections.map((c) => (
            <div key={c.agentId} className="flex flex-col gap-0.5 border-t border-line/60 pt-0.5 text-[10px]" data-testid={"router-connection-" + c.agentId}>
              <div className="flex items-center gap-1.5">
                <Badge tone={c.state === "connected" ? "ok" : c.state === "testing" ? "accent" : "warn"}>{c.state}</Badge>
                <span className="text-fg">{c.name}</span>
                {c.transport !== null && <span className="font-mono text-faint">{c.transport}</span>}
                {c.state !== "connected" && c.state !== "testing" && (
                  <button
                    type="button"
                    className={BUTTON}
                    data-testid={"router-test-" + c.agentId}
                    onClick={() => void api.testConnection(c.agentId, false)
                      .then(async (r) => {
                        const ok = await askConfirm({
                          title: "Start a test run?",
                          message: r.text,
                          confirmLabel: "Run test",
                        });
                        if (!ok) return;
                        await api.testConnection(c.agentId, true);
                        toastNow("Testing " + c.name, "info");
                      })
                      .catch((e: unknown) => toastNow(errorText(e), "error"))}
                  >
                    Test connection
                  </button>
                )}
                <span className={c.handshakeOk ? "text-ok" : "text-faint"}>handshake {c.handshakeOk ? "✓" : "✗"}</span>
                <span className={c.hasUsableQuota ? "text-ok" : "text-faint"}>usable allowance {c.hasUsableQuota ? "✓" : "✗"}</span>
                {c.answeredModel !== null && <span className="truncate font-mono text-faint">answered by {c.answeredModel}</span>}
                {settings !== null && settings.harnessOwnedWrites && c.state === "connected" && (
                  <label className="ml-auto flex items-center gap-1 text-faint">
                    <input
                      type="checkbox"
                      checked={settings.directAccess[c.agentId] === true}
                      onChange={(e) => {
                        const allowed = e.target.checked;
                        if (allowed) {
                          void askConfirm({
                            title: "Allow direct file access?",
                            message:
                              "This agent will edit files itself. Harness-Studio will snapshot first and show you a diff after, but cannot stop it mid-task.",
                            confirmLabel: "Allow",
                          }).then((ok) => {
                            if (ok) {
                              void api.saveRouter({ directAccess: { agentId: c.agentId, allowed } }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"));
                            }
                          });
                          return;
                        }
                        void api.saveRouter({ directAccess: { agentId: c.agentId, allowed } }).then(setSettings).catch((err: unknown) => toastNow(errorText(err), "error"));
                      }}
                    />
                    Allow {c.name} direct file access
                  </label>
                )}
              </div>
              <div className="text-faint">{c.way !== null ? c.way + ". " : ""}{c.note}</div>
              {c.state === "needs sign-in" && <div className="text-warn" data-testid={"router-signin-" + c.agentId}>Sign in to {c.name} in its own app or terminal, then press Try again.</div>}
              {c.tried.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-faint">{c.tried.length} attempt{c.tried.length === 1 ? "" : "s"}</summary>
                  {c.tried.map((t, i) => (
                    <div key={i} className={"font-mono " + (t.ok ? "text-ok" : "text-warn")}>
                      {t.ok ? "✓" : "✗"} [{t.transport}] {t.command ?? t.way} · {Math.round(t.ms / 1000)}s{t.answeredModel != null ? " · " + t.answeredModel : ""}{t.error !== undefined ? " · " + t.error : ""}
                    </div>
                  ))}
                </details>
              )}
            </div>
          ))}
        </div>
      )}
      {state.cooldowns.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <div className="text-[11px] text-muted">Resting after a limit or failure</div>
          {state.cooldowns.map((c) => (
            <div key={c.key} className="flex items-center gap-1.5 text-[10px]">
              <span className="font-mono text-fg">{c.key}</span>
              <span className="text-faint">{c.state !== undefined ? c.state + " · " : ""}{c.reason} · {c.state === "QUOTA_EXHAUSTED" ? "resets " + new Date(c.until).toLocaleString() : "back at " + new Date(c.until).toLocaleTimeString()}</span>
              <button type="button" className={BUTTON + " ml-auto"} onClick={() => void api.clearCooldown(c.key).then(setState).catch((e: unknown) => toastNow(errorText(e), "error"))}>Try now</button>
            </div>
          ))}
        </div>
      )}
      {state.decisions.length > 0 && (
        <details open className="text-[10px]">
          <summary className="cursor-pointer text-[11px] text-muted">Recent routing ({state.decisions.length})</summary>
          {state.decisions.map((d, i) => (
            <div key={i} className="mt-0.5 border-t border-line/60 pt-0.5" data-testid="router-decision">
              <div className="flex items-center gap-1.5">
                <Badge tone={LEVEL_TONE[d.rating.level]}>{d.rating.level}</Badge>
                <span className="min-w-0 flex-1 truncate text-fg" data-testid="router-decision-title" title={d.prompt}>{d.title ?? d.prompt}</span>
                <span className="text-faint">{new Date(d.at).toLocaleTimeString()}</span>
              </div>
              <div className="text-faint">{d.rating.why.join("; ")}</div>
              {d.mode !== undefined && <div className="text-faint" data-testid="router-decision-mode">{d.mode}{d.model != null ? " · model " + d.model : ""}{d.effort != null ? " · effort " + d.effort : ""}</div>}
              {d.tried.map((t, j) => (
                <div key={j} className={"font-mono " + (t.result === "answered" ? "text-ok" : "text-warn")}>
                  {t.result === "answered" ? "✓" : "✗"} {t.key}{t.transport !== null ? " over " + t.transport : ""} · {t.result} · {Math.round(t.ms / 1000)}s{t.result !== "answered" ? " · " + t.detail : ""}
                </div>
              ))}
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
