/**
 * Routing → Brain: the OpenClaw Gateway that hosts the routing model (the primary brain). The Gateway only answers routing
 * questions (intent, level, time, unclear, named app); the CLI and desktop AI apps stay the workers. If it is off, slow or wrong,
 * UNIVERSAL-HARNESS's own rules route the prompt.
 */
import { useCallback, useEffect, useState } from "react";
import type { OpenClawPutBody, OpenClawView } from "../../lib/routing-types";
import { api } from "../../lib/api";
import { errorText, useApp } from "../../store/app";
import { Badge, Skeleton } from "../primitives";
import { BUTTON, INPUT } from "./shared";

export function BrainTab() {
  const toastNow = useApp((s) => s.toastNow);
  const [view, setView] = useState<OpenClawView | null>(null);
  const [address, setAddress] = useState("");
  const [agent, setAgent] = useState("");
  const [timeout, setTimeoutMs] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);

  const adopt = useCallback((next: OpenClawView) => {
    setView(next);
    setAddress(next.settings.baseUrl);
    setAgent(next.settings.brainAgentId);
    setTimeoutMs(String(next.settings.timeoutMs));
  }, []);

  const [failure, setFailure] = useState<string | null>(null);
  const read = useCallback(() => {
    setFailure(null);
    void api.openclaw().then(adopt).catch((e: unknown) => setFailure(errorText(e)));
  }, [adopt]);
  useEffect(read, [read]);

  const act = async (work: () => Promise<OpenClawView>, done?: string): Promise<void> => {
    setBusy(true);
    try {
      adopt(await work());
      if (done !== undefined) toastNow(done, "info");
    } catch (e) {
      toastNow(errorText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const save = (body: OpenClawPutBody, done?: string) => act(() => api.saveOpenclaw(body), done);

  if (view === null) return <Skeleton label="Asking about the routing brain…" rows={5} testId="brain-skeleton" error={failure} onRetry={read} />;
  const { settings, status } = view;
  const fallbackRate = status.decisions + status.fallbacks === 0 ? null : Math.round((status.fallbacks / (status.decisions + status.fallbacks)) * 100);

  return (
    <div className="flex flex-col gap-3" data-testid="routing-brain">
      <p className="text-[11px] leading-4 text-muted">
        The primary brain is your own small routing model, hosted by an OpenClaw Gateway on this computer. It only reads a prompt and
        says what kind of work it is, how hard, and how long. The deterministic router then picks the app, and the CLI and desktop AI
        apps do the work. It never writes code and never gets a tool. If it is off, slow or unsure, the built-in rules route the prompt.
      </p>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-[12px] text-fg">Connection</h3>
        <label className="flex items-center gap-1.5 text-[11px] text-muted">
          <input type="checkbox" checked={settings.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked })} data-testid="brain-enabled" />
          Use OpenClaw
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-muted">
          <input type="checkbox" checked={settings.useBrain} disabled={busy || !settings.enabled} onChange={(e) => void save({ useBrain: e.target.checked })} data-testid="brain-use-brain" />
          Ask the routing model how hard each prompt is and which app fits
        </label>
        <label className="flex flex-col gap-0.5 text-[10px] text-faint">
          Gateway address (this computer only)
          <input value={address} onChange={(e) => setAddress(e.target.value)} className={INPUT + " w-full font-mono"} data-testid="brain-address" />
        </label>
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex min-w-0 flex-col gap-0.5 text-[10px] text-faint">
            Routing agent
            <input value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="brain" className={INPUT + " w-full min-w-0 font-mono"} data-testid="brain-agent" />
          </label>
          <label className="flex min-w-0 flex-col gap-0.5 text-[10px] text-faint">
            Deadline (ms)
            <input value={timeout} onChange={(e) => setTimeoutMs(e.target.value)} inputMode="numeric" className={INPUT + " w-full min-w-0"} data-testid="brain-timeout" />
          </label>
        </div>
        <div className="text-[10px] leading-4 text-faint">
          The first answer after the Gateway starts waits for the model to load (about 10 to 20 seconds for the trained model), so a deadline
          of 30000 avoids a fallback on that first prompt. UNIVERSAL-HARNESS also sends one warm-up question in the background.
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => void save({ baseUrl: address.trim(), brainAgentId: agent.trim(), timeoutMs: Math.max(250, Math.min(60_000, Number(timeout) || 4000)) }, "Saved")}
            data-testid="brain-save"
          >
            Save
          </button>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => void act(() => api.checkOpenclaw(), "Checked")} data-testid="brain-check">
            {busy ? "Working…" : "Check connection"}
          </button>
        </div>
      </section>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-[12px] text-fg">Gateway token</h3>
        <div className="flex items-center gap-1.5 text-[11px] text-muted">
          <Badge tone={status.tokenConfigured ? "ok" : "warn"}>{status.tokenConfigured ? "stored in the vault" : "not set"}</Badge>
          <span className="text-faint">It is a full-access key for the Gateway, so it is kept in the key store, never in a file or shown here.</span>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Paste the Gateway token"
            className={INPUT + " min-w-0 flex-1 font-mono"}
            data-testid="brain-token"
          />
          <button
            type="button"
            className={BUTTON}
            disabled={busy || token.trim() === ""}
            onClick={() => void save({ token: token.trim() }, "Token stored").then(() => setToken(""))}
            data-testid="brain-token-save"
          >
            Store
          </button>
          {status.tokenConfigured && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void save({ token: null }, "Token removed")}>Remove</button>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-1" data-testid="brain-status">
        <h3 className="text-[12px] text-fg">Status</h3>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <Badge tone={status.health === null ? "neutral" : status.health.ok ? "ok" : "danger"}>
            {status.health === null ? "not checked" : status.health.ok ? "Gateway reachable · " + status.health.latencyMs + " ms" : "Gateway not reachable"}
          </Badge>
          <Badge tone={status.pluginReachable === null ? "neutral" : status.pluginReachable ? "ok" : "danger"}>
            {status.pluginReachable === null ? "routing model not checked" : status.pluginReachable ? "routing model answers" : "routing model not answering"}
          </Badge>
          <span className="text-faint">{status.decisions} decisions · {status.fallbacks} fell back to the rules{fallbackRate !== null ? " (" + fallbackRate + "%)" : ""}</span>
        </div>
        {status.lastDecision !== null && (
          <div className="font-mono text-[10px] text-muted" data-testid="brain-last-decision">
            last: {status.lastDecision.intent}, {status.lastDecision.level} → {status.lastDecision.decision} ({status.lastDecision.reason}) in {status.lastDecision.latencyMs} ms · {new Date(status.lastDecision.at).toLocaleTimeString()}
          </div>
        )}
        {status.lastError !== null && (
          <div className="text-[10px] text-warn" data-testid="brain-last-error">
            last problem ({status.lastError.kind}): {status.lastError.message} · {new Date(status.lastError.at).toLocaleTimeString()}
          </div>
        )}
        {status.health?.error !== undefined && !status.health.ok && <div className="text-[10px] text-danger">{status.health.error}</div>}
      </section>
    </div>
  );
}
