/** Lets code that has no handle on the server context (the router) ask for one throttled autopilot re-run. */
let handler: (() => void) | null = null;

export function setAutopilotRerun(fn: (() => void) | null): void {
  handler = fn;
}

/** A routed prompt found no usable candidate: the autopilot may re-check the machine (throttled, only once it is scheduled). */
export function requestAutopilotRerun(): void {
  try { handler?.(); } catch { /* never breaks a prompt */ }
}
