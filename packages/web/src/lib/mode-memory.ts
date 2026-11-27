/** The permission mode a session had before it went into Plan, so leaving Plan restores it. */
export type Mode = "default" | "auto" | "acceptEdits" | "plan" | "bypass";

const MODES: readonly string[] = ["default", "auto", "acceptEdits", "bypass"];
const key = (sessionId: string | null) => "hs.mode-before-plan." + (sessionId ?? "");

export function rememberMode(sessionId: string | null, mode: string): void {
  try {
    window.localStorage.setItem(key(sessionId), mode);
  } catch {
    // Without storage the session leaves Plan in Manual.
  }
}

export function modeBeforePlan(sessionId: string | null): Mode {
  try {
    const mode = window.localStorage.getItem(key(sessionId));
    return mode !== null && MODES.includes(mode) ? (mode as Mode) : "default";
  } catch {
    return "default";
  }
}
