/**
 * The Universal Router's brain key.
 *
 * The router needs one model API key to classify each prompt and reach the apps on this computer.
 * The user pastes a single key. The server reads from the key's shape which provider it belongs to;
 * the list lets the user say it instead. Only a key its provider accepts unlocks Routing.
 * Until then every Routing setting stays locked and nothing is routed.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { Icon } from "./icons";

const LOCALSTORAGE_KEY = "hs.routerKeyAsked";

export interface BrainKeyFormProps {
  /** Called after a provider answered and the key was stored. */
  onSaved: () => void;
  /** Compact spacing for the Settings page. */
  compact?: boolean;
  /** False when the user has just picked some permissions by hand: "Turn everything on" then starts unticked. */
  offerEverything?: boolean;
}

/** What "Turn everything on" does, next to every control that does it (server: router/everything-on.ts). */
export const EVERYTHING_TEXT =
  "Finds the AI apps on this computer, connects them with a short test prompt on your own accounts, uses their windows, lets coding agents change files, and switches on OpenClaw and screen control (it still asks before using mouse or keyboard). Claude is included, although Anthropic's terms restrict automated use of its app. Apps you switched off by hand stay off, and you can switch off any of it later.";

/** The form: one key, Test key, and Activate brain (which only succeeds after a provider answers). */
export function BrainKeyForm({ onSaved, compact = false, offerEverything = true }: BrainKeyFormProps) {
  const toastNow = useApp((s) => s.toastNow);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const setRouterLocked = useApp((s) => s.setRouterLocked);
  const [key, setKey] = useState("");
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<{ id: string; name: string }[]>([]);
  const [everything, setEverything] = useState(offerEverything);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; provider?: string; error?: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    window.setTimeout(() => inputRef.current?.focus(), 30);
    // Without the list the key's own shape still decides, so a failure here is not shown.
    api.brainProviders().then((answer) => setProviders(answer.providers), () => undefined);
  }, []);

  const chosen = provider === "" ? undefined : provider;
  const labelOf = (id: string): string => providers.find((p) => p.id === id)?.name ?? id;

  const testKey = async (): Promise<void> => {
    const secret = key.trim();
    if (secret === "") return;
    setResult(null);
    setBusy(true);
    try {
      const answer = await api.testBrainKey(secret, chosen);
      setResult(answer);
      toastNow(
        answer.ok
          ? "Key works with " + labelOf(answer.provider ?? "") + ". Press Activate brain to unlock routing."
          : "Test failed: " + (answer.error ?? "no provider accepted the key"),
        answer.ok ? "info" : "warn",
      );
    } catch (error) {
      setResult({ ok: false, error: errorText(error) });
      toastNow("Test error: " + errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const activate = async (): Promise<void> => {
    const secret = key.trim();
    if (secret === "") return;
    setBusy(true);
    setResult(null);
    try {
      // The server tries the key first; a refused key changes nothing and stays locked.
      const view = await api.saveBrainKey(secret, chosen, everything);
      setRouterLocked(false);
      localStorage.setItem(LOCALSTORAGE_KEY, "1");
      void refreshProviders();
      toastNow(
        "Brain active" + (view.brainProvider !== null ? " (" + labelOf(view.brainProvider) + ")" : "") + ". Routing is unlocked." + (everything ? " Everything is on; your AI apps are being found and connected." : ""),
        "info",
      );
      onSaved();
    } catch (error) {
      setResult({ ok: false, error: errorText(error) });
      toastNow(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="brain-key-form">
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          type="password"
          value={key}
          onChange={(event) => {
            setKey(event.target.value);
            setResult(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && key.trim() !== "") void activate();
          }}
          placeholder="Paste your API key…"
          aria-label="API key"
          autoComplete="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-sm border border-line bg-surface px-2 font-mono text-[11.5px] text-fg outline-none focus:border-accent"
          data-testid="router-key-input"
        />
        <button
          type="button"
          onClick={() => void testKey()}
          disabled={busy || key.trim() === ""}
          className="h-8 shrink-0 rounded-sm border border-line bg-surface-2 px-2.5 text-[11px] text-muted hover:text-fg disabled:opacity-40"
          data-testid="router-key-test"
          title="Check the key before saving"
        >
          {busy ? "Working…" : "Test key"}
        </button>
      </div>

      <label className="flex items-center gap-2 text-[11px] text-muted">
        <span className="shrink-0">Provider</span>
        <select
          value={provider}
          onChange={(event) => {
            setProvider(event.target.value);
            setResult(null);
          }}
          className="h-7 min-w-0 flex-1 rounded-sm border border-line bg-surface px-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
          data-testid="router-key-provider"
        >
          <option value="">Find it from the key</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-start gap-2 text-[11px] text-muted">
        <input type="checkbox" className="mt-0.5" checked={everything} disabled={busy} onChange={(event) => setEverything(event.target.checked)} data-testid="router-key-everything" />
        <span>
          <span className="text-fg">Turn everything on</span>
          <span className="mt-0.5 block text-[10.5px] leading-4 text-faint">{EVERYTHING_TEXT}</span>
        </span>
      </label>

      {result && (
        <div className="flex items-start gap-2" data-testid="router-key-test-result">
          <Icon name={result.ok ? "check" : "alert"} size={12} className={"mt-0.5 shrink-0 " + (result.ok ? "text-ok" : "text-fg")} />
          <span className="min-w-0 break-words text-[11px]">
            {result.ok
              ? "Key works with " + labelOf(result.provider ?? "") + ". Press Activate brain to unlock routing."
              : "Test failed: " + (result.error ?? "no provider accepted the key")}
          </span>
        </div>
      )}

      <div className={"flex items-center justify-between gap-2 " + (compact ? "" : "border-t border-line pt-3")}>
        <span className="text-[10.5px] text-faint">
          The key is tested with its provider before anything is saved.
        </span>
        <button
          type="button"
          onClick={() => void activate()}
          disabled={busy || key.trim() === ""}
          className="h-7 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
          data-testid="router-key-save"
        >
          {busy ? "Checking…" : "Activate brain"}
        </button>
      </div>
    </div>
  );
}

export function RouterKeyDialog() {
  const open = useApp((s) => s.routerKeyDialogOpen);
  const setOpen = useApp((s) => s.setRouterKeyDialogOpen);
  const routerLocked = useApp((s) => s.routerLocked);

  if (!open) return null;

  const skip = (): void => {
    localStorage.setItem(LOCALSTORAGE_KEY, "1");
    setOpen(false);
  };

  return (
    <div
      className="hs-fade fixed inset-0 z-[60] flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) skip();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") skip();
      }}
      data-testid="router-key-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="router-key-title"
    >
      <div className="hs-scale-in w-full max-w-md rounded-xl border border-line-strong bg-surface shadow-2xl">
        {routerLocked && (
          <div
            data-testid="router-locked-notice"
            className="flex items-center gap-2 px-4 py-2 border-b border-accent/40 bg-accent/10 text-[11px] text-accent"
          >
            <Icon name="shield" size={12} className="shrink-0" />
            Universal Router is locked until you add a brain key
          </div>
        )}
        <div className="flex items-start gap-2.5 px-4 pt-4">
          <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/40 bg-accent/10 text-accent">
            <Icon name="target" size={14} />
          </span>
          <div className="min-w-0">
            <h2 id="router-key-title" className="text-[13.5px] font-semibold text-fg">
              Activate the router's brain
            </h2>
            <p className="mt-1 text-[12px] leading-5 text-muted">
              Paste one model API key. It becomes the router's brain: it classifies each prompt and reaches the desktop
              apps and coding agents on this computer. It never edits files by itself.
              <br /><br />
              <strong>Any provider works. The key is checked first, and only when it answers does Routing unlock.</strong>
            </p>
          </div>
        </div>

        <div className="px-4 pb-3 pt-3">
          <BrainKeyForm onSaved={() => setOpen(false)} />
        </div>

        <div className="flex items-center justify-start border-t border-line px-4 py-2.5">
          <button
            type="button"
            onClick={skip}
            className="text-[11.5px] text-faint hover:text-fg"
            data-testid="router-key-skip"
          >
            {routerLocked ? "Continue without brain key" : "Skip for now"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** True once a key was given on this machine (used only to decide whether to offer the dialog again). */
export function shouldAskForRouterKey(): boolean {
  try {
    return localStorage.getItem(LOCALSTORAGE_KEY) !== "1";
  } catch {
    return false;
  }
}
