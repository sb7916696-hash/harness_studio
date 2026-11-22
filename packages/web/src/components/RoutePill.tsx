/**
 * Navbar pill for the router, on a session running on "Universal Router · Auto": how hard the
 * last prompt was, which CLI model took it, and what the session is doing. Click for the
 * hand-overs behind it, what each level would pick now, and what is resting after a limit.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CliRouterView } from "@harness-studio/shared";
import { api } from "../lib/api";
import { deriveActivity } from "../lib/activity";
import { useApp } from "../store/app";
import { useSession } from "../store/session";
import { Badge, Spinner } from "./primitives";

const LEVEL_TONE = { easy: "ok", medium: "accent", hard: "warn" } as const;

export function RoutePill() {
  const [state, setState] = useState<CliRouterView | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const providerId = useSession((s) => s.detail?.providerId ?? null);
  const parts = useSession((s) => s.parts);
  const busy = useSession((s) => s.busy);
  const approvals = useSession((s) => s.approvals.length);
  const questions = useSession((s) => s.questions.length);
  const plans = useSession((s) => s.plans.length);
  const workspace = useApp((s) => s.workspace?.path ?? null);
  const activity = useMemo(() => deriveActivity({ parts, busy, approvals, questions, plans, workspace }), [parts, busy, approvals, questions, plans, workspace]);
  const openSettings = useApp((s) => s.setSettingsOpen);
  const onRouter = providerId === "router";

  const load = useCallback(() => void api.cliRouter().then(setState).catch(() => undefined), []);
  useEffect(() => {
    if (!onRouter) return;
    load();
    const timer = window.setInterval(load, 2000);
    return () => window.clearInterval(timer);
  }, [onRouter, load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (box.current !== null && !box.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  if (!onRouter || state === null) return null;
  const last = state.decisions[0];
  const handedOver = last !== undefined && last.tried.length > 1;
  const step = activity === null ? "Idle" : activity.label + (activity.target !== "" ? " " + activity.target : "");
  const now = last?.picked ?? (busy && last !== undefined ? last.tried.at(-1)?.key ?? null : null);

  return (
    <div className="relative" ref={box}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={"inline-flex h-6 max-w-[460px] items-center gap-1.5 rounded-sm border px-1.5 font-mono text-[10px] " + (handedOver ? "border-warn/50 text-warn" : "border-line text-muted hover:text-fg")}
        data-testid="route-pill"
        title="Universal Router"
      >
        {busy ? <Spinner size={9} /> : <span aria-hidden>⚡</span>}
        <span className="truncate">
          [ROUTER]{last !== undefined ? " " + last.rating.level.toUpperCase() : ""} → {now ?? "waiting for a prompt"}{handedOver ? " (handed over)" : ""} — {step}
        </span>
      </button>
      {open && (
        <div className="hs-scroll absolute right-0 top-7 z-30 max-h-[70vh] w-96 overflow-y-auto rounded-md border border-line bg-surface p-1.5 shadow-lg" data-testid="route-dropdown">
          {last !== undefined && (
            <div className="border-b border-line pb-1">
              <div className="flex items-center gap-1.5">
                <Badge tone={LEVEL_TONE[last.rating.level]}>{last.rating.level}</Badge>
                <span className="min-w-0 flex-1 truncate text-[11px] text-fg">{last.prompt}</span>
              </div>
              <div className="text-[10px] text-faint">{last.rating.why.join("; ")}</div>
              {last.tried.map((t, i) => (
                <div key={i} className={"font-mono text-[10px] " + (t.result === "answered" ? "text-ok" : "text-warn")}>
                  {t.result === "answered" ? "✓" : "✗"} {t.key} · {t.result}{t.result !== "answered" ? " · " + t.detail : ""}
                </div>
              ))}
            </div>
          )}
          {(["easy", "medium", "hard"] as const).map((level) => (
            <div key={level} className="mt-1 text-[10px]" data-testid={"route-level-" + level}>
              <Badge tone={LEVEL_TONE[level]}>{level}</Badge> <span className="text-muted">{state.preview[level].slice(0, 3).map((c) => c.label).join(" → ") || "no model free"}</span>
            </div>
          ))}
          {state.cooldowns.length > 0 && (
            <div className="mt-1 border-t border-line pt-1 text-[10px] text-faint">
              Resting: {state.cooldowns.map((c) => c.key + " (" + c.reason + ")").join(", ")}
            </div>
          )}
          <button type="button" className="mt-1 w-full rounded-sm px-1 py-0.5 text-left text-[11px] text-accent hover:bg-surface-2" onClick={() => { setOpen(false); openSettings(true); }}>
            Open Universal Router settings
          </button>
        </div>
      )}
    </div>
  );
}
