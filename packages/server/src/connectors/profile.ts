/**
 * A learned ConnectorProfile per app, persisted as JSON. Versioned twice: PROFILE_SCHEMA (the file shape) and
 * PROBE_VERSION (the probing logic): an upgrade of the CLI itself (a different `version` string) or of the probes
 * makes the profile stale, so the app is re-probed instead of trusting old flags.
 */
import path from "node:path";
import { globalRedactor } from "../vault/redactor.js";
import type { MechanismId, Outcome } from "./types.js";

export const PROFILE_SCHEMA = 1;
/** Raised whenever the probes or the planner change what they would conclude. */
export const PROBE_VERSION = 1;

export interface ChosenWay {
  wayId: string;
  mechanism: MechanismId;
  args: string[];
  parser: "ndjson" | "json" | "text";
  /** Approval flags that were needed (and consented to) to make it non-interactive. */
  approvalArgs: string[];
  promptRegex: string | null;
  bracketedPaste: boolean;
  stdin: "close" | "open";
}

export interface ConnectorProfile {
  schema: number;
  probeVersion: number;
  key: string;
  command: string;
  resolvedPath: string | null;
  /** The CLI's own version string: a change re-probes. */
  appVersion: string | null;
  probedAt: number;
  chosen: ChosenWay | null;
  /** All ways found, in order, for display and fallback. */
  wayIds: string[];
  /** Readiness signals learned (e.g. startup ms, prompt regex). */
  readiness: { startupMs: number | null; promptRegex: string | null };
  lastSuccess: { at: number; wayId: string; ms: number } | null;
  /** Failures per way id since the last success of that way. */
  failures: Record<string, number>;
  lastOutcome: Outcome | null;
  /** needs-login / needs-payment are remembered so the UI can say so without trying again. */
  blocked: { outcome: "needs-login" | "needs-payment"; at: number } | null;
}

export interface ProfileFs {
  readFile(p: string): string | null;
  writeFile(p: string, content: string): void;
  mkdirp(p: string): void;
}

export const profileKey = (command: string): string => path.basename(command).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");

/** The profile key of a target: its own `key`, else the program's name. */
export const targetKey = (t: { command: string; key?: string }): string => (t.key !== undefined ? profileKey(t.key) : profileKey(t.command));

export function newProfile(init: { command: string; key?: string; resolvedPath: string | null; appVersion: string | null; now: number }): ConnectorProfile {
  return {
    schema: PROFILE_SCHEMA,
    probeVersion: PROBE_VERSION,
    key: init.key !== undefined ? profileKey(init.key) : profileKey(init.command),
    command: init.command,
    resolvedPath: init.resolvedPath,
    appVersion: init.appVersion,
    probedAt: init.now,
    chosen: null,
    wayIds: [],
    readiness: { startupMs: null, promptRegex: null },
    lastSuccess: null,
    failures: {},
    lastOutcome: null,
    blocked: null,
  };
}

/** Why a stored profile may not be trusted, or null when it is fine. */
export function staleReason(p: ConnectorProfile, current: { appVersion: string | null; resolvedPath: string | null }, now: number, maxAgeMs = 14 * 24 * 3600_000): string | null {
  if (p.schema !== PROFILE_SCHEMA) return "profile schema changed";
  if (p.probeVersion !== PROBE_VERSION) return "probe logic changed";
  if (current.appVersion !== null && p.appVersion !== null && current.appVersion !== p.appVersion) return "app upgraded " + p.appVersion + " -> " + current.appVersion;
  if (current.resolvedPath !== p.resolvedPath) return "executable moved";
  if (now - p.probedAt > maxAgeMs) return "older than " + Math.round(maxAgeMs / 86400_000) + " days";
  return null;
}

export function recordSuccess(p: ConnectorProfile, wayId: string, ms: number, now: number): ConnectorProfile {
  const failures = { ...p.failures };
  delete failures[wayId];
  return { ...p, lastSuccess: { at: now, wayId, ms }, failures, lastOutcome: "ok", blocked: null };
}

export function recordFailure(p: ConnectorProfile, wayId: string, outcome: Outcome, now: number): ConnectorProfile {
  if (outcome === "needs-login" || outcome === "needs-payment") return { ...p, lastOutcome: outcome, blocked: { outcome, at: now } };
  return { ...p, failures: { ...p.failures, [wayId]: (p.failures[wayId] ?? 0) + 1 }, lastOutcome: outcome };
}

export class ProfileStore {
  constructor(
    private readonly dir: string,
    private readonly fs: ProfileFs,
  ) {}
  private file(key: string): string {
    return path.join(this.dir, key + ".json");
  }
  load(key: string): ConnectorProfile | null {
    const raw = this.fs.readFile(this.file(key));
    if (raw === null) return null;
    try {
      const p = JSON.parse(raw) as ConnectorProfile;
      return typeof p === "object" && p !== null && p.key === key ? p : null;
    } catch {
      return null;
    }
  }
  save(p: ConnectorProfile): void {
    this.fs.mkdirp(this.dir);
    this.fs.writeFile(this.file(p.key), JSON.stringify(globalRedactor.redactObject(p, 0, true), null, 2));
  }
}
