/**
 * Floating notice shown when the Universal Router is locked and the key dialog
 * is closed. Clicking it opens the dialog.
 */
import { useApp } from "../store/app";
import { Icon } from "./icons";

export function RouterLockNotice() {
  const routerLocked = useApp((s) => s.routerLocked);
  const routerKeyDialogOpen = useApp((s) => s.routerKeyDialogOpen);
  const setRouterKeyDialogOpen = useApp((s) => s.setRouterKeyDialogOpen);

  if (!routerLocked || routerKeyDialogOpen) return null;

  return (
    <button
      type="button"
      onClick={() => setRouterKeyDialogOpen(true)}
      className="hs-fade fixed bottom-6 left-1/2 -translate-x-1/2 z-[55] flex items-center gap-2 px-3 py-1.5 rounded-full border border-line-strong bg-surface shadow-xl text-[11px] text-fg focus:outline-none focus:ring-2 focus:ring-accent"
      data-testid="router-lock-float"
      aria-label="Universal Router is locked — click to add an API key"
    >
      <Icon name="shield" size={11} className="text-accent" />
      Universal Router is locked — add any model API key to unlock
    </button>
  );
}
