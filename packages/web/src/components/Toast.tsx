/**
 * Transient toast (single slot, store-managed 5 s timeout).
 *
 * Monochrome by design: a white-on-black or black-on-white chip with a soft glow,
 * never an orange or blue accent. The icon carries the meaning.
 * When `toast.tone === "error"` it is deep red, reserved for a failed run.
 */
import { useApp } from "../store/app";
import { Icon } from "./icons";

export function Toast() {
  const toast = useApp((s) => s.toast);
  const dismiss = useApp((s) => s.dismissToast);
  // The "router is locked" pill sits in the same place: the message goes above it, or its Dismiss could not be reached.
  const pill = useApp((s) => s.routerLocked && !s.routerKeyDialogOpen);
  if (toast === null) return null;

  const failed = toast.tone === "error";
  const shell = failed
    ? "hs-toast-error border-[var(--hs-danger)]/70 text-[var(--hs-danger)]"
    : "hs-toast-mono border-[var(--hs-toast-line)] text-[var(--hs-toast-fg)]";

  return (
    <div
      className={"hs-fade pointer-events-none fixed inset-x-0 z-50 flex justify-center px-4 " + (pill ? "bottom-16" : "bottom-5")}
      role="status"
      aria-live={failed ? "assertive" : "polite"}
      data-testid="toast"
      data-tone={toast.tone}
    >
      <div
        className={
          "hs-toast pointer-events-auto flex max-w-[min(560px,92vw)] items-center gap-2 rounded-lg border px-3 py-2 text-[12.5px] backdrop-blur " +
          shell
        }
      >
        <Icon name={failed ? "alert" : toast.tone === "warn" ? "alert" : "check"} size={12} />
        <span className="min-w-0 flex-1 leading-snug">{toast.text}</span>
        <button
          type="button"
          onClick={dismiss}
          className="shrink-0 opacity-60 transition-opacity hover:opacity-100"
          aria-label="Dismiss"
        >
          <Icon name="x" size={11} />
        </button>
      </div>
    </div>
  );
}
