/**
 * A box of code or commands with a copy button in its top right corner. What is copied is exactly the text in the box.
 */
import { useState, type ReactNode } from "react";

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard permission (an unusual browser or an http address): the old way.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const done = document.execCommand("copy");
    area.remove();
    return done;
  }
}

export function CopyButton({ text, className = "", label }: { text: string; className?: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const label_ = label ?? "Copy";
  const title = state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : label_;
  const shown = state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : label_;
  return (
    <button
      type="button"
      className={"flex items-center gap-1 rounded-sm border border-line bg-code-bg px-1 py-0.5 text-[10px] text-muted hover:text-fg focus-visible:text-fg " + className}
      title={title}
      aria-label={title}
      data-testid="copy-button"
      onClick={() => {
        void copy(text).then((ok) => {
          setState(ok ? "copied" : "failed");
          window.setTimeout(() => setState("idle"), 1500);
        });
      }}
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        {state === "copied" ? (
          <path d="M3 8.5l3.2 3L13 4.5" />
        ) : (
          <>
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M3.5 10.5h-.3A1.2 1.2 0 012 9.3V3.2A1.2 1.2 0 013.2 2h6.1a1.2 1.2 0 011.2 1.2v.3" />
          </>
        )}
      </svg>
      <span>{shown}</span>
    </button>
  );
}

export function CopyBox({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div className="relative">
      {children}
      <CopyButton text={text} className="absolute right-1.5 top-2" />
    </div>
  );
}
