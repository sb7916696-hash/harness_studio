/**
 * Confirmation requests without a React import: the API layer needs them too,
 * and it cannot import the store (the store imports the API). The store registers
 * the in-app dialog once, at start-up; until then a plain browser prompt stands in.
 */
export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
}

type ConfirmHandler = (options: ConfirmOptions) => Promise<boolean>;

let handler: ConfirmHandler | null = null;

export function setConfirmHandler(next: ConfirmHandler | null): void {
  handler = next;
}

export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  if (handler !== null) return handler(options);
  if (typeof window === "undefined" || typeof window.confirm !== "function") return Promise.resolve(false);
  return Promise.resolve(window.confirm(options.message));
}
