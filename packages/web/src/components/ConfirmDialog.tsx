/**
 * In-app confirmation modal. Every prompt that used window.confirm goes through
 * here, so the answer arrives as a dialog inside Harness-Studio, never a browser
 * or OS popup.
 */
import { useEffect, useRef } from "react";
import { useApp } from "../store/app";
import { Icon } from "./icons";

export function ConfirmDialog() {
  const request = useApp((s) => s.confirm);
  const resolve = useApp((s) => s.resolveConfirm);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (request === null) return;
    confirmRef.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        resolve(false);
      } else if (event.key === "Enter") {
        event.preventDefault();
        resolve(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [request, resolve]);

  if (request === null) return null;

  return (
    <div
      className="hs-fade fixed inset-0 z-[60] flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) resolve(false);
      }}
      data-testid="confirm-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
    >
      <div className="hs-scale-in w-full max-w-md rounded-xl border border-line-strong bg-surface shadow-2xl">
        <div className="flex items-start gap-2.5 px-4 pt-4">
          <span
            className={
              "mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border " +
              (request.tone === "danger" ? "border-danger/40 bg-danger/10 text-danger" : "border-line bg-surface-2 text-fg")
            }
          >
            <Icon name={request.tone === "danger" ? "alert" : "help"} size={14} />
          </span>
          <div className="min-w-0">
            <h2 id="confirm-title" className="text-[13.5px] font-semibold text-fg">
              {request.title}
            </h2>
            <p className="mt-1 whitespace-pre-line text-[12px] leading-5 text-muted">{request.message}</p>
          </div>
        </div>
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-line px-4 py-2.5">
          <button
            type="button"
            onClick={() => resolve(false)}
            className="h-7 rounded-md border border-line bg-surface-2 px-2.5 text-[12px] text-muted hover:text-fg"
            data-testid="confirm-cancel"
          >
            {request.cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={() => resolve(true)}
            className={
              "h-7 rounded-md px-2.5 text-[12px] font-medium " +
              (request.tone === "danger"
                ? "bg-danger text-white hover:opacity-90"
                : "bg-accent text-accent-fg hover:opacity-90")
            }
            data-testid="confirm-accept"
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
