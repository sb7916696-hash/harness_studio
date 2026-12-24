/** Routing → Rules: what the router may never do, set by the user: models it never uses, who writes files, and which kinds of app it uses. */
import { useEffect, useState } from "react";
import type { RouterView } from "@harness-studio/shared";
import { api } from "../../lib/api";
import { errorText, useApp } from "../../store/app";
import { Skeleton } from "../primitives";
import { BUTTON } from "./shared";

export function RulesTab() {
  const toastNow = useApp((s) => s.toastNow);
  const [settings, setSettings] = useState<RouterView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [word, setWord] = useState("");
  const load = () => void api.router().then((v) => { setSettings(v); setFailure(null); }).catch((e: unknown) => setFailure(errorText(e)));
  useEffect(load, []);
  if (settings === null) return <Skeleton label="Reading your rules…" rows={4} testId="rules-skeleton" error={failure} onRetry={load} />;
  const save = (change: Parameters<typeof api.saveRouter>[0]) => void api.saveRouter(change).then(setSettings).catch((e: unknown) => toastNow(errorText(e), "error"));
  const add = () => {
    const next = word.trim().toLowerCase();
    if (next === "") return;
    setWord("");
    if (!settings.blockedModels.includes(next)) save({ blockedModels: [...settings.blockedModels, next] });
  };
  return (
    <section className="flex flex-col gap-3" data-testid="routing-rules">
      <div className="flex flex-col gap-1">
        <h3 className="text-[12px] text-fg">Never use</h3>
        <p className="text-[11px] leading-4 text-muted">A model or app whose name has one of these words is never picked, in any app or provider. Remove a word to let the router use it again.</p>
        <div className="flex flex-wrap gap-1" data-testid="rules-blocked">
          {settings.blockedModels.length === 0 && <span className="text-[11px] text-faint">Nothing is left out.</span>}
          {settings.blockedModels.map((w) => (
            <span key={w} className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 pl-1.5 font-mono text-[11px] text-fg">
              {w}
              <button type="button" className="h-6 px-1.5 text-faint hover:text-danger" aria-label={"Allow " + w + " again"} title={"Allow " + w + " again"} onClick={() => save({ blockedModels: settings.blockedModels.filter((x) => x !== w) })} data-testid={"rules-unblock-" + w}>×</button>
            </span>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <input value={word} onChange={(e) => setWord(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} maxLength={60} placeholder="A word of the name, such as gemini" aria-label="Word of a model never to use" className="h-6 w-64 rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent" data-testid="rules-block-word" />
          <button type="button" className={BUTTON} disabled={word.trim() === ""} onClick={add} data-testid="rules-block-add">Add</button>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <h3 className="text-[12px] text-fg">How work is done</h3>
        <label className="flex items-start gap-1.5 text-[11px] text-muted" data-testid="router-owned-writes">
          <input type="checkbox" className="mt-0.5" checked={settings.harnessOwnedWrites} onChange={(e) => save({ harnessOwnedWrites: e.target.checked })} />
          <span><span className="text-fg">Harness-Studio writes the files</span><span className="block text-[10px] text-faint">Every change goes through its own tools and can be undone. Off: an app may edit files itself.</span></span>
        </label>
        <label className="flex items-start gap-1.5 text-[11px] text-muted" data-testid="router-desktop-only">
          <input type="checkbox" className="mt-0.5" checked={settings.desktopOnly} onChange={(e) => save({ desktopOnly: e.target.checked })} />
          <span><span className="text-fg">Desktop apps only</span><span className="block text-[10px] text-faint">For trying the desktop apps: no command-line agent and no provider model is used.</span></span>
        </label>
      </div>
    </section>
  );
}
