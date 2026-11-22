/** Shared bits of the Routing screens. */
import { useCallback, useEffect, useState } from "react";
import type { RouterView } from "@harness-studio/shared";
import { api } from "../../lib/api";

export const BUTTON = "h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg disabled:opacity-40";
export const INPUT = "h-6 rounded-sm border border-line bg-surface-2 px-1.5 text-[11px] text-fg outline-none focus:border-accent";

/** Polls the router while it is on screen; the scan, limits and bridge change from elsewhere. */
export function useRouterView(intervalMs = 2000): [RouterView | null, (view: RouterView) => void, () => Promise<void>] {
  const [view, setView] = useState<RouterView | null>(null);
  const load = useCallback(async () => {
    try {
      setView(await api.router());
    } catch {
      /* the next poll tries again */
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), intervalMs);
    return () => window.clearInterval(timer);
  }, [load, intervalMs]);
  return [view, setView, load];
}
