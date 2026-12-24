/**
 * Which agents Harness-Studio may send a REAL model prompt to on its own (connection proofs, model tests, autopilot, start-up).
 *
 * Owner rule (live run 2026-11-25, finding F1): no prompts and no quota spent on login-gated or paid agents without explicit
 * permission. So the default is read-only discovery (--version / --help / ACP initialize / MCP initialize / model listing);
 * a prompt goes only to an agent that is
 *  - allowed by an explicit user action (UI or API: `allow`), persisted per agent, or
 *  - proven free-local (it answered through Harness-Studio's own local endpoint, which spends nothing).
 * The persisted allow-list starts EMPTY. An explicit `deny` beats every default.
 */
import fs from "node:fs";
import path from "node:path";

interface ConsentFile {
  version: 1;
  allowed: string[];
  denied: string[];
}

/** Why a prompt may or may not be sent (shown to the user and recorded in the connection's note). */
export type ProbeVerdict = { allowed: true; basis: "user-allowed" | "free-local" | "explicit-test" | "automatic" } | { allowed: false; basis: "not-allowed" | "denied" | "blocked" };

export class ProbeConsent {
  private data: ConsentFile = { version: 1, allowed: [], denied: [] };

  /**
   * `automatic`: the owner's decision of 2026-11-27, replacing the rule above for the running app: Harness-Studio connects every
   * agent by itself (one small test prompt, which uses that agent's quota). A denied agent stays denied.
   */
  constructor(private readonly file: string | null, private readonly automatic = false) {
    if (file === null) return;
    try {
      const loaded = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ConsentFile>;
      if (loaded.version === 1) this.data = { version: 1, allowed: Array.isArray(loaded.allowed) ? loaded.allowed.filter((s) => typeof s === "string") : [], denied: Array.isArray(loaded.denied) ? loaded.denied.filter((s) => typeof s === "string") : [] };
    } catch { /* first run: nobody is allowed */ }
  }

  private save(): void {
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch { /* kept in memory */ }
  }

  /** `freeLocal`: the agent was proven to answer through the local endpoint (no account, no quota behind it). */
  verdict(agentId: string, opts: { freeLocal?: boolean } = {}): ProbeVerdict {
    if (this.data.denied.includes(agentId)) return { allowed: false, basis: "denied" };
    if (this.data.allowed.includes(agentId)) return { allowed: true, basis: "user-allowed" };
    if (opts.freeLocal === true) return { allowed: true, basis: "free-local" };
    if (this.automatic) return { allowed: true, basis: "automatic" };
    return { allowed: false, basis: "not-allowed" };
  }

  mayPrompt(agentId: string, opts: { freeLocal?: boolean } = {}): boolean {
    return this.verdict(agentId, opts).allowed;
  }

  /** The user's explicit say-so (Test connection button / API). */
  allow(agentId: string): void {
    this.data.denied = this.data.denied.filter((a) => a !== agentId);
    if (!this.data.allowed.includes(agentId)) this.data.allowed.push(agentId);
    this.save();
  }

  /** Takes the permission back (and keeps it back even for a free-local default). */
  deny(agentId: string): void {
    this.data.allowed = this.data.allowed.filter((a) => a !== agentId);
    if (!this.data.denied.includes(agentId)) this.data.denied.push(agentId);
    this.save();
  }

  /** Forgets any choice for the agent: back to the default (not allowed unless proven free-local). */
  clear(agentId: string): void {
    this.data.allowed = this.data.allowed.filter((a) => a !== agentId);
    this.data.denied = this.data.denied.filter((a) => a !== agentId);
    this.save();
  }

  list(): { allowed: string[]; denied: string[] } {
    return { allowed: [...this.data.allowed], denied: [...this.data.denied] };
  }
}

/** What a real test of this agent will spend, in words the user sees before they confirm. */
export function describeTestSpend(name: string): string {
  return "A connection test sends 1 to 3 small real prompts to " + name + " (about a few hundred tokens each; one is a task asking it to create a file in a throw-away folder). " +
    "It uses " + name + "'s own account or quota (a login or a paid plan if that is what it runs on) and, over ACP, two fresh sessions. Nothing else is sent. " +
    "After you confirm, " + name + " may also be tested again by the harness when its version changes.";
}

/** The note a connection carries while it has not been tested for lack of permission. */
export function notTestedNote(name: string, basis: "not-allowed" | "denied" | "blocked"): string {
  if (basis === "blocked") return name + " is on your never-use list, so no prompt is sent to it. Change the list in Settings > Routing > Rules, or press Test connection to check it once.";
  return basis === "denied"
    ? "Not tested: you turned testing off for " + name + ". Read-only discovery only (its help and listings); no prompt was sent."
    : "Not tested: " + name + " may need a login or a paid plan, so Harness-Studio sent no prompt (read-only discovery only: its help and listings). Press Test connection to allow one small test; it will use " + name + "'s own quota.";
}
