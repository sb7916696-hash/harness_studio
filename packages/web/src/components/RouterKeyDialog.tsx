/**
 * The Universal Router's brain key.
 *
 * The router needs one model API key to classify each prompt and reach the apps on this computer.
 * The user pastes a single key; they do not pick a provider. The server works out which provider the
 * key belongs to by trying the ones it could be, and only a key some provider accepts unlocks Routing.
 * Until then every Routing setting stays locked and nothing is routed.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { Icon } from "./icons";

const LOCALSTORAGE_KEY = "hs.routerKeyAsked";

/** Friendly names for the providers the key could turn out to be. */
const PROVIDER_LABELS: Record<string, string> = {
  gemini: "Google Gemini",
  google: "Google Gemini",
  groq: "Groq",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  xai: "xAI",
  moonshot: "Moonshot",
  minimax: "MiniMax",
  cerebras: "Cerebras",
  nvidia: "NVIDIA",
  zai: "Z.ai",
};

const labelOf = (id: string): string => PROVIDER_LABELS[id] ?? id;

export interface BrainKeyFormProps {
  /** Called after a provider answered and the key was stored. */
  onSaved: () => void;
  /** Compact spacing for the Settings page. */
  compact?: boolean;
}

/** The form: one key, Test key, and Activate brain (which only succeeds after a provider answers). */
export function BrainKeyForm({ onSaved, compact = false }: BrainKeyFormProps) {
  const toastNow = useApp((s) => s.toastNow);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const setRouterLocked = useApp((s) => s.setRouterLocked);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; provider?: string; error?: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    window.setTimeout(() => inputRef.current?.focus(), 30);
  }, []);

  const testKey = async (): Promise<void> => {
    const secret = key.trim();
    if (secret === "") return;
    setResult(null);
    setBusy(true);
    try {
      const answer = await api.testBrainKey(secret);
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
      const view = await api.saveBrainKey(secret);
      setRouterLocked(false);
      localStorage.setItem(LOCALSTORAGE_KEY, "1");
      void refreshProviders();
      toastNow(
        "Brain active" + (view.brainProvider !== null ? " (" + labelOf(view.brainProvider) + ")" : "") + ". Routing is unlocked.",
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

      {result && (
        <div className="flex items-center gap-2" data-testid="router-key-test-result">
          <Icon name={result.ok ? "check" : "alert"} size={12} className={result.ok ? "text-ok" : "text-danger"} />
          <span className="text-[11px]">
            {result.ok
              ? "Key works with " + labelOf(result.provider ?? "") + ". Press Activate brain to unlock routing."
              : "Test failed: " + (result.error ?? "no provider accepted the key")}
          </span>
        </div>
      )}

      <div className={"flex items-center justify-between gap-2 " + (compact ? "" : "border-t border-line pt-3")}>
        <span className="text-[10.5px] text-faint">
          Any provider's key works. It is tested before anything is saved.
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
