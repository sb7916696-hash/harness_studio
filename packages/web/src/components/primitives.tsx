/** Small presentational primitives shared by every panel. */
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { ActivityGlyph } from "./ActivityGlyph";
import { Icon, type IconName } from "./icons";

export function Spinner({ size = 12, className = "" }: { size?: number; className?: string }) {
  return (
    <span
      className={"inline-flex text-accent " + className}
      data-testid="spinner"
      role="status"
      aria-label="running"
    >
      <ActivityGlyph kind="thinking" size={size} />
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-sm border border-line bg-surface-2 px-1 font-mono text-[10px] leading-4 text-faint">
      {children}
    </kbd>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  label: string;
  size?: number;
  active?: boolean;
}

export function IconButton({
  icon,
  label,
  size = 14,
  active = false,
  className = "",
  ...rest
}: IconButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={
        "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-transparent text-muted transition-colors hover:border-line hover:bg-surface-2 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 " +
        (active ? "text-fg " : "") +
        className
      }
      {...rest}
    >
      <Icon name={icon} size={size} />
    </button>
  );
}

export function Badge({
  children,
  tone = "neutral",
  testId,
  className = "",
}: {
  children: ReactNode;
  tone?: "neutral" | "ok" | "warn" | "danger" | "accent";
  testId?: string;
  className?: string;
}) {
  const tones: Record<string, string> = {
    neutral: "border-line text-muted",
    ok: "border-ok/40 text-ok",
    warn: "border-warn/40 text-warn",
    danger: "border-danger/40 text-danger",
    accent: "border-accent/40 text-accent",
  };
  return (
    <span
      data-testid={testId}
      className={
        "inline-flex items-center gap-1 rounded-sm border px-1.5 py-0 font-mono text-[10px] uppercase tracking-wide " +
        tones[tone] +
        " " +
        className
      }
    >
      {children}
    </span>
  );
}

export function EmptyState({ text, hint }: { text: string; hint?: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
      <div className="text-sm text-muted">{text}</div>
      {hint !== undefined && <div className="text-xs text-faint">{hint}</div>}
    </div>
  );
}

const BAR_WIDTHS = ["w-11/12", "w-3/4", "w-5/6", "w-2/3"];

/**
 * What a panel shows while it waits for the server: what is being read, and pulsing bars where the rows will come. With
 * `error` it says what went wrong instead (and offers another try), so nothing spins forever.
 */
export function Skeleton({ label = "Loading…", rows = 3, testId, error = null, onRetry }: { label?: string; rows?: number; testId?: string; error?: string | null; onRetry?: () => void }) {
  if (error !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-warn" role="alert" data-testid={testId} data-failed="">
        <span className="min-w-0 break-words">{error}</span>
        {onRetry !== undefined && (
          <button type="button" onClick={onRetry} className="h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg">
            Try again
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5" role="status" aria-busy="true" data-testid={testId} data-skeleton="">
      <span className="text-[11px] text-faint">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} aria-hidden className={"block h-3 animate-pulse rounded-sm bg-surface-3 motion-reduce:animate-none " + BAR_WIDTHS[i % BAR_WIDTHS.length]} />
      ))}
    </div>
  );
}

export function Divider() {
  return <div className="h-px w-full bg-line" />;
}
