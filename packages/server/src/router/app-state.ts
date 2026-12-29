/**
 * What the Apps page says about a command-line agent: its real connection (router/connect.ts), the same record the router picks from.
 * The page used to keep test results of its own, so an agent could read "ready" there while the router knew it was signed out.
 */
import type { DiscoveredApp } from "../desktop-scan.js";
import type { Connection } from "./connect.js";

type Verdict = Pick<DiscoveredApp, "status" | "reasonCode" | "humanReason" | "fixHint" | "connectability" | "connectabilityNote">;

const RETEST = "Press Test connection when that is done.";

/** The last thing the agent itself said while it was tried, shortened. */
function lastError(c: Connection): string {
  const said = [...c.tried].reverse().find((t) => !t.ok && (t.error ?? "").trim() !== "")?.error ?? "";
  return said.replace(/\s+/g, " ").trim().slice(0, 220);
}

export function verdictOf(c: Connection, command: string | null): Verdict | null {
  const attention = (reasonCode: DiscoveredApp["reasonCode"], humanReason: string, fixHint = ""): Verdict => ({ status: "needs attention", reasonCode, humanReason, fixHint, connectability: "NEEDS_ATTENTION", connectabilityNote: humanReason });
  const said = lastError(c);
  const run = command === null ? "Open it once" : "Run `" + command + "` once in a terminal";
  switch (c.state) {
    case "connected":
      return { status: "connected", reasonCode: "CONNECTED", humanReason: c.note, fixHint: "", connectability: "CONNECTED", connectabilityNote: "It answered a real test over " + (c.transport ?? "its command line") + "." };
    case "testing":
      return { status: "ready", reasonCode: "READY_NOT_TESTED", humanReason: c.note, fixHint: "" };
    case "not signed in":
    case "needs sign-in":
      return attention("NOT_LOGGED_IN", "It is not signed in" + (said !== "" ? " (it said: " + said + ")" : "") + ". " + run + " and sign in. " + RETEST, run + " and sign in. " + RETEST);
    case "uses an API key":
      return attention("NOT_LOGGED_IN", c.note);
    case "quota exhausted":
    case "rate limited":
      return attention("QUOTA_REACHED", c.note);
    case "busy":
      return attention(c.relayDown === true ? "PROVIDER_NOT_RUNNING" : "TIMEOUT", c.note);
    case "no way found":
      return attention("HEADLESS_COMMAND_FAILED", c.note + (said !== "" ? " It said: " + said : ""));
    case "interactive only":
      return { status: "not connectable", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", humanReason: c.note, fixHint: "", connectability: "UNCONNECTABLE", connectabilityNote: c.note };
    case "not tested":
      return { status: "ready", reasonCode: "READY_NOT_TESTED", humanReason: c.note, fixHint: "" };
    default:
      return null;
  }
}
