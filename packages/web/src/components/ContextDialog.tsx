/**
 * The context size of a project: how much of a conversation the model is sent before Harness-Studio summarizes the older part. Asked
 * once, when a new project is opened (server: a folder nothing was asked in yet), and not again for its sessions. Settings > General
 * changes it later.
 */
import { useState } from "react";
import { CONTEXT_SIZES } from "@harness-studio/shared";
import { useApp } from "../store/app";
import { Icon } from "./icons";

const ABOUT: Record<number, { name: string; text: string }> = {
  128_000: { name: "128K", text: "Fast and light on your quota. Good for most projects, and works with every app." },
  400_000: { name: "400K", text: "Remembers more of long work and larger projects. Uses more quota." },
  1_000_000: { name: "1M", text: "For very large projects and very long sessions. Slowest, and uses the most quota." },
};
const sizeName = (n: number): string => ABOUT[n]?.name ?? Math.round(n / 1000) + "K";

export function ContextDialog() {
  const workspace = useApp((s) => s.workspace);
  const waiting = useApp((s) => s.setupOpen !== null || s.trustDialogOpen);
  const save = useApp((s) => s.setProjectContext);
  const [chosen, setChosen] = useState<number>(CONTEXT_SIZES[0]);
  const [busy, setBusy] = useState(false);

  if (waiting || workspace?.askContext !== true) return null;

  const start = (): void => {
    setBusy(true);
    void save(chosen).finally(() => {
      setBusy(false);
      setChosen(CONTEXT_SIZES[0]);
    });
  };

  return (
    <div
      className="hs-fade fixed inset-0 z-50 flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="context-title"
      data-testid="context-dialog"
    >
      <form
        className="hs-scale-in hs-scroll max-h-full w-full max-w-md overflow-y-auto rounded-xl border border-line-strong bg-surface shadow-2xl"
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
      >
        <div className="px-5 pt-5">
          <div className="break-all font-mono text-[11px] text-faint">{workspace.path}</div>
          <h2 id="context-title" className="mt-1 text-[16px] font-semibold text-fg">How much context should this project use?</h2>
          <p className="mt-1 text-[12.5px] leading-5 text-muted">
            Context is how much of your conversation and files the model can remember at once. You are asked once for each new project.
          </p>
        </div>
        <div className="mt-3 flex flex-col gap-2 px-5" role="radiogroup" aria-labelledby="context-title">
          {CONTEXT_SIZES.map((size, index) => (
            <label
              key={size}
              className={"flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 " + (chosen === size ? "border-accent bg-surface-2" : "border-line hover:border-line-strong")}
              data-testid={"context-" + size}
            >
              <input type="radio" name="context-size" className="mt-1 accent-[var(--hs-accent)]" autoFocus={index === 0} checked={chosen === size} onChange={() => setChosen(size)} />
              <span className="min-w-0">
                <span className="text-[13px] font-medium text-fg">{sizeName(size)}</span>
                <span className="mt-0.5 block text-[11.5px] leading-[17px] text-muted">{ABOUT[size]?.text}</span>
              </span>
            </label>
          ))}
        </div>
        <p className="flex items-start gap-2 px-5 pt-3 text-[11.5px] leading-[17px] text-faint">
          <Icon name="alert" size={12} className="mt-0.5 shrink-0" />
          If the model in use holds less than this, Harness-Studio summarizes the older part so the work carries on.
        </p>
        <div className="flex justify-end px-5 py-4">
          <button type="submit" disabled={busy} className="h-8 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40" data-testid="context-start">
            Start project
          </button>
        </div>
      </form>
    </div>
  );
}

/** The same choice in Settings, for the open project. */
export function ContextField() {
  const chosen = useApp((s) => s.workspace?.contextWindow ?? null);
  const save = useApp((s) => s.setProjectContext);
  return (
    <div className="flex gap-1" role="group" aria-label="Context size of this project" data-testid="context-field">
      {CONTEXT_SIZES.map((size) => (
        <button
          key={size}
          type="button"
          aria-pressed={(chosen ?? CONTEXT_SIZES[0]) === size}
          onClick={() => void save(size)}
          className={"h-7 rounded-md border px-2 text-[11px] " + ((chosen ?? CONTEXT_SIZES[0]) === size ? "border-accent text-fg" : "border-line text-muted hover:text-fg")}
          data-testid={"context-set-" + size}
        >
          {sizeName(size)}
        </button>
      ))}
    </div>
  );
}
